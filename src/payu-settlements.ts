import {createHash} from 'node:crypto';
import {z} from 'zod';
import {config,payuConfigured} from './config.js';
import {ensure} from './http.js';
import {certificateDatePayments,examPayments,payments} from './models.js';

export const settlementSyncConfigured=payuConfigured&&config.PAYU_ENV==='live';
const dateStamp=z.string().regex(/^20\d\d-\d\d-\d\d(?:[ T].*)?$/).transform(value=>value.slice(0,10)).pipe(z.iso.date());
const identifier=z.union([z.string(),z.number()]).transform(String).pipe(z.string().trim().min(1).max(120));
const optionalIdentifier=identifier.nullish().or(z.literal('')).transform(value=>value||undefined);
const money=z.union([z.number(),z.string()]).transform(String)
  .refine(value=>/^-?\d{1,11}(?:\.\d{1,8})?$/.test(value))
  .transform(value=>{
    const [whole,fraction='']=value.replace(/^-/,'').split('.');
    const cents=Number(whole)*100+Number(fraction.padEnd(2,'0').slice(0,2));
    return (value.startsWith('-')?-1:1)*(cents+(Number(fraction[2]??0)>=5?1:0));
  });
const batchSchema=z.object({
  settlementId:identifier,utrNumber:identifier,settlementCompletedDate:dateStamp,
  settlementAmount:money,settlementCurrency:z.literal('INR').optional(),
  transaction:z.array(z.object({
    action:z.string(),payuId:optionalIdentifier,merchantTransactionId:optionalIdentifier,
    transactionAmount:z.unknown().optional(),merchantNetAmount:z.unknown().optional(),
  })),
});
type Batch=z.infer<typeof batchSchema>;
export type SettlementEntry={_id:string;settlementId:string;utr:string;settledOn:string;salesMonth:string;amount:number;gross:number};
const responseSchema=z.object({status:z.number(),message:z.string().optional(),msg:z.string().optional(),result:z.unknown()});
const pageSchema=z.object({totalCount:z.number().int().nonnegative(),data:z.array(batchSchema)});
const paymentModels=[payments,examPayments,certificateDatePayments];
const dayMs=86_400_000;
const isoDay=(value:number)=>new Date(value).toISOString().slice(0,10);
function standaloneAdjustmentMonth(settledOn:string){
  if(Number(settledOn.slice(-2))>4)return settledOn.slice(0,7);
  return isoDay(Date.parse(settledOn.slice(0,7)+'-01')-dayMs).slice(0,7);
}

async function settlementWindow(from:string,to:string,fetcher:typeof fetch){
  const batches:Batch[]=[];
  const pageSize=100;
  for(let page=1;page<=100;page++){
    const date=new Date().toUTCString();
    const signature=createHash('sha512').update('|'+date+'|'+config.PAYU_MERCHANT_SALT).digest('hex');
    const params=new URLSearchParams({dateFrom:from,dateTo:to,page:String(page),pageSize:String(pageSize)});
    let result:ReturnType<typeof responseSchema.safeParse>|undefined;
    try{
      const response=await fetcher('https://info.payu.in/settlement/range?'+params,{
        headers:{Date:date,Authorization:`hmac username="${config.PAYU_MERCHANT_KEY}", algorithm="sha512", headers="date", signature="${signature}"`},
        signal:AbortSignal.timeout(10_000),
      });
      if(response.ok)result=responseSchema.safeParse(await response.json());
    }catch{/* Provider failures are surfaced without recording a successful sync. */}
    ensure(result?.success,502,'PayU settlements are unavailable. Check the merchant API access and retry.');
    const body=result.data;
    if(page===1&&body.status===1&&[body.message,body.msg,body.result].includes('No data found'))return batches;
    const parsed=pageSchema.safeParse(body.result);
    ensure(body.status===0&&parsed.success,502,'PayU returned an invalid settlement report');
    batches.push(...parsed.data.data);
    if(batches.length>=parsed.data.totalCount)return batches;
    ensure(parsed.data.data.length>0,502,'PayU returned an incomplete settlement report');
  }
  ensure(false,502,'PayU returned too many settlement pages to complete this sync');
}

export async function readPayuSettlements(month:string,today:string,firstMonth:string,retryDays:string[]=[],fetcher=fetch){
  const start=Math.max(Date.parse(firstMonth+'-01'),Date.parse(month+'-01')-7*dayMs);
  const end=Date.parse(today);
  const windows:[string,string][]=[];
  for(const date of retryDays){
    const instant=Date.parse(date);
    if(instant<start&&instant<=end)windows.push([date,date]);
  }
  for(let date=start;date<=end;date+=3*dayMs)windows.push([isoDay(date),isoDay(Math.min(end,date+2*dayMs))]);
  const batches=new Map<string,Batch>();
  for(let index=0;index<windows.length;index+=4){
    const results=await Promise.all(windows.slice(index,index+4).map(([from,to])=>settlementWindow(from,to,fetcher)));
    for(const batch of results.flat())batches.set(batch.settlementId,batch);
  }
  const captures=[...batches.values()].flatMap(batch=>batch.transaction.filter(line=>line.action.toLowerCase()==='capture'));
  const gatewayIds=captures.flatMap(line=>line.payuId?['payu:'+line.payuId]:[]);
  const orders=captures.flatMap(line=>line.merchantTransactionId?[line.merchantTransactionId]:[]);
  const matches=(await Promise.all(paymentModels.map(model=>model.find({
    testMode:{$ne:true},status:{$in:['paid','needs_review','refunded']},
    $or:[{gatewayPaymentId:{$in:gatewayIds}},{gatewayOrderId:{$in:orders},gatewayPaymentId:/^payu:/}],
  }).select('gatewayPaymentId gatewayOrderId verifiedAt createdAt').lean()))).flat();
  const byPayment=new Map(matches.map(row=>[row.gatewayPaymentId,row]));
  const byOrder=new Map(matches.map(row=>[row.gatewayOrderId,row]));
  const entries:SettlementEntry[]=[];
  const unmatchedDays=new Set<string>();
  let unmatched=0;
  for(const batch of batches.values()){
    const parts=new Map<string,{amount:number;gross:number}>();
    let incomplete=false;
    for(const line of batch.transaction){
      if(line.action.toLowerCase()!=='capture')continue;
      const payment=line.payuId?byPayment.get('payu:'+line.payuId):byOrder.get(line.merchantTransactionId);
      const capturedAt=payment&&(payment.verifiedAt??payment.createdAt);
      const net=money.safeParse(line.merchantNetAmount),gross=money.safeParse(line.transactionAmount);
      if(!(capturedAt instanceof Date)||!net.success||!gross.success||net.data<0||gross.data<=0){incomplete=true;break;}
      const salesMonth=new Date(capturedAt.getTime()+330*60_000).toISOString().slice(0,7);
      const part=parts.get(salesMonth)??{amount:0,gross:0};
      part.amount+=net.data;
      part.gross+=gross.data;
      parts.set(salesMonth,part);
    }
    if(incomplete||batch.settlementCompletedDate>today||(!batch.transaction.length&&batch.settlementAmount!==0)){
      unmatched++;
      unmatchedDays.add(batch.settlementCompletedDate);
      continue;
    }
    const months=[...parts.keys()].sort();
    const residual=batch.settlementAmount-[...parts.values()].reduce((sum,part)=>sum+part.amount,0);
    const adjustmentMonth=(residual<0?months[0]:months.at(-1))??standaloneAdjustmentMonth(batch.settlementCompletedDate);
    const adjusted=parts.get(adjustmentMonth)??{amount:0,gross:0};
    adjusted.amount+=residual;
    parts.set(adjustmentMonth,adjusted);
    for(const [salesMonth,part] of parts){
      if(salesMonth<firstMonth)continue;
      entries.push({_id:batch.settlementId+':'+salesMonth,settlementId:batch.settlementId,utr:batch.utrNumber,
        settledOn:batch.settlementCompletedDate,salesMonth,...part});
    }
  }
  return {entries,unmatched,unmatchedDays:[...unmatchedDays]};
}
