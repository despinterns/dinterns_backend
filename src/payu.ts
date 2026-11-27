import {createHash} from 'node:crypto';
import {z} from 'zod';
import {config,payuConfigured,production} from './config.js';
import {ensure,equal,mobile} from './http.js';

export const payuTransactionId=z.string().regex(/^di[a-f0-9]{22}$/);
const payuPaymentId=z.string().trim().regex(/^\d{1,40}$/);
const responseStatus=z.union([z.literal(1),z.literal('1')]);
const amountValue=z.union([z.string(),z.number()]).transform(String);
const sha512=(fields:string[])=>createHash('sha512').update(fields.join('|')).digest('hex');
const commandUrl=()=>config.PAYU_ENV==='live'
  ? 'https://info.payu.in/merchant/postservice.php?form=2'
  : 'https://test.payu.in/merchant/postservice.php?form=2';

export function payuAmountInPaise(value:string){
  const parts=/^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(value);
  ensure(parts,502,'PayU returned an invalid amount');
  return Number(parts[1])*100+Number((parts[2]??'').padEnd(2,'0'));
}

type Customer={fullName:string;email:string;mobileNumber:string};
export function payuCheckout(txnid:string,paise:number,productinfo:string,customer:Customer){
  const name=(customer.fullName??'').trim().split(/\s+/u)[0];
  const phone=mobile.safeParse(customer.mobileNumber);
  ensure(name&&phone.success&&z.email().safeParse(customer.email).success,400,'Add a valid name, email and mobile number to your account before checkout');
  const callbackBase=config.PAYU_CALLBACK_BASE_URL||(production?config.FRONTEND_URL:'http://localhost:'+config.PORT);
  const callback=new URL('/api/payments/payu/return',callbackBase).href;
  const fields={
    key:config.PAYU_MERCHANT_KEY,txnid,amount:(paise/100).toFixed(2),productinfo,
    firstname:name,email:customer.email,phone:phone.data.slice(-10),surl:callback,furl:callback,curl:callback,
  };
  return {
    action:config.PAYU_ENV==='live'?'https://secure.payu.in/_payment':'https://test.payu.in/_payment',
    fields:{...fields,hash:sha512([fields.key,txnid,fields.amount,productinfo,name,fields.email,...Array<string>(10).fill(''),config.PAYU_MERCHANT_SALT])},
  };
}

async function command(name:string,reference:string,extra:Record<string,string>={}){
  requirePayu();
  const key=config.PAYU_MERCHANT_KEY;
  const response=await fetch(commandUrl(),{
    method:'POST',body:new URLSearchParams({key,command:name,var1:reference,hash:sha512([key,name,reference,config.PAYU_MERCHANT_SALT]),...extra}),
    redirect:'error',signal:AbortSignal.timeout(8000),
  }).catch(()=>null);
  ensure(response?.ok,502,'PayU verification is temporarily unavailable');
  const json:unknown=await response.json().catch(()=>null);
  ensure(json,502,'PayU returned an invalid verification response');
  return json;
}

export function requirePayu(){
  ensure(payuConfigured,503,'PayU checkout is unavailable');
}

const verifyResponse=z.object({
  status:z.union([z.number(),z.string()]),
  transaction_details:z.record(z.string(),z.unknown()),
});
const verifiedDetail=z.object({
  txnid:payuTransactionId,mihpayid:payuPaymentId,amt:amountValue,status:z.string(),unmappedstatus:z.string(),
  currency:z.string().optional(),
});
const missingDetail=z.object({status:z.literal('Not Found'),mihpayid:z.literal('Not Found')});
export async function verifyPayuPayment(transactionId:string){
  const parsed=verifyResponse.safeParse(await command('verify_payment',transactionId));
  ensure(parsed.success,502,'PayU could not verify this transaction');
  const raw=parsed.data.transaction_details[transactionId];
  if(String(parsed.data.status)==='0'&&missingDetail.safeParse(raw).success)return null;
  const result=verifiedDetail.safeParse(raw);
  ensure(responseStatus.safeParse(parsed.data.status).success&&result.success,502,'PayU could not verify this transaction');
  const {txnid,mihpayid,amt,currency}=result.data;
  ensure(txnid===transactionId&&(!currency||currency==='INR'),409,'PayU payment details do not match the order');
  const status=result.data.status.toLowerCase(),unmappedstatus=result.data.unmappedstatus.toLowerCase();
  let settlementStatus='authorized';
  if(status==='success'&&unmappedstatus==='captured')settlementStatus='captured';
  if(status==='failure'&&['failed','bounced','dropped','usercancelled'].includes(unmappedstatus))settlementStatus='failed';
  return {id:'payu:'+mihpayid,order_id:txnid,amount:payuAmountInPaise(amt),currency:'INR',status:settlementStatus};
}

const callbackSchema=z.object({
  txnid:payuTransactionId,key:z.string(),hash:z.string().regex(/^[0-9a-f]{128}$/i),
  status:z.string(),amount:z.string(),productinfo:z.string(),firstname:z.string(),email:z.string(),
  udf1:z.string().default(''),udf2:z.string().default(''),udf3:z.string().default(''),udf4:z.string().default(''),udf5:z.string().default(''),
  additional_charges:z.string().optional(),additionalCharges:z.string().optional(),
});
export function authenticatePayuCallback(body:unknown){
  requirePayu();
  const fields=callbackSchema.parse(body);
  const {key,status,txnid,amount,productinfo,firstname,email,udf1,udf2,udf3,udf4,udf5,hash}=fields;
  const parts=[config.PAYU_MERCHANT_SALT,status,...Array<string>(5).fill(''),udf5,udf4,udf3,udf2,udf1,email,firstname,productinfo,amount,txnid,key];
  const additional=fields.additional_charges||fields.additionalCharges;
  if(additional)parts.unshift(additional);
  ensure(equal(key,config.PAYU_MERCHANT_KEY)&&equal(hash.toLowerCase(),sha512(parts)),400,'Invalid PayU callback signature');
  return txnid;
}

export const payuRefundWebhook=z.object({
  action:z.literal('refund'),status:z.string(),merchantTxnId:payuTransactionId,mihpayid:payuPaymentId,key:z.string(),
});
const refundAction=z.object({mihpayid:payuPaymentId,amt:amountValue,status:z.string(),action:z.string()});
const refundResponse=z.object({status:responseStatus,transaction_details:z.record(z.string(),z.record(z.string(),refundAction))});
export async function verifiedPayuRefunds(payUID:string){
  const result=refundResponse.safeParse(await command('check_action_status',payUID,{var2:'payuid'}));
  const actions=result.success&&result.data.transaction_details[payUID];
  ensure(actions,502,'PayU could not verify this refund');
  let total=0;
  for(const action of Object.values(actions)){
    if(action.mihpayid===payUID&&action.action==='refund'&&action.status.toLowerCase()==='success'){
      total+=payuAmountInPaise(action.amt);
    }
  }
  return total;
}
