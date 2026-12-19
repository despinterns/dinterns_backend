import {z} from 'zod';
import {string,oid,email} from './http.js';
import {audits,certificateDatePayments,coordinatorPayouts,examPayments,labPayments,payments,referralRewards,users} from './models.js';
import {upiAddress} from './employees.js';

export const payoutMonth=z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/,'Choose a valid month');
const offset=330*60_000;
export function indiaDate(now=new Date()){return new Date(now.getTime()+offset).toISOString().slice(0,10);}
export function monthBounds(month:string){
  const [year,index]=month.split('-').map(Number);
  return {start:new Date(Date.UTC(year,index-1,1)-offset),end:new Date(Date.UTC(year,index,1)-offset)};
}
export function adjacentPayoutMonth(month:string,offsetMonths:1|-1){
  const [year,index]=month.split('-').map(Number);
  return new Date(Date.UTC(year,index-1+offsetMonths,1)).toISOString().slice(0,7);
}
export function monthlyPayDate(month:string,day:number){
  const [year,index]=month.split('-').map(Number);
  const last=new Date(Date.UTC(year,index,0)).getUTCDate();
  return month+'-'+String(Math.min(day,last)).padStart(2,'0');
}
// A missed payout remains eligible on the next configured day, never before the sales month ends.
export function nextPayDate(day:number,today=indiaDate(),salesMonth?:string){
  let month=today.slice(0,7);
  if(salesMonth&&salesMonth>=month)month=adjacentPayoutMonth(salesMonth,1);
  const date=monthlyPayDate(month,day);
  return date<today?monthlyPayDate(adjacentPayoutMonth(month,1),day):date;
}

const bps=z.number().int().min(0).max(10000);
const allocation=z.object({
  id:z.string().uuid(),label:string(2,80),kind:z.enum(['founder','employee','maintenance','reserve']),
  percentBps:bps,receiptEmail:email.optional(),userId:oid.optional(),upiId:upiAddress.optional(),
}).strict().refine(row=>!row.receiptEmail||row.kind==='founder','Only founders need a receipt email').refine(row=>row.kind==='employee'?!row.upiId:!row.userId&&(row.kind==='founder'||!row.upiId),
  'Select an employee for a staff share or enter a UPI ID for a founder');
export const payoutSettingsInput=z.object({revision:z.number().int().nonnegative(),taxBps:bps,gstBps:bps,
  allocations:z.array(allocation).min(2).max(60)}).strict().superRefine((value,ctx)=>{
  const rows=value.allocations;
  const error=(message:string)=>ctx.addIssue({code:'custom',path:['allocations'],message});
  if(value.taxBps+value.gstBps>10000)ctx.addIssue({code:'custom',path:['gstBps'],message:'Combined deductions cannot exceed 100%'});
  if(rows.filter(row=>row.kind==='maintenance').length!==1||rows.filter(row=>row.kind==='reserve').length!==1)
    error('Keep one maintenance row and one reserve row');
  if(new Set(rows.map(row=>row.id)).size!==rows.length)error('Each allocation must have its own ID');
  const employees=rows.flatMap(row=>row.userId?[row.userId]:[]);
  if(new Set(employees).size!==employees.length)error('Assign each employee to one allocation');
});
export type Allocation=z.infer<typeof allocation>;
export type PayoutSettings=Omit<z.infer<typeof payoutSettingsInput>,'revision'>;

const initialRows=[
  ['Co-founder 1','founder',1700],['Co-founder 2','founder',1700],['Co-founder 3','founder',1700],
  ['Employee 1','employee',1300],['Employee 2','employee',1300],
  ['Site maintenance','maintenance',700],['Reserve','reserve',600],
] as const;
export const payoutDefaults:PayoutSettings={taxBps:200,gstBps:1800,allocations:initialRows.map(([label,kind,percentBps],index)=>({
  id:'00000000-0000-4000-8000-'+String(index+1).padStart(12,'0'),label,kind,percentBps,
}))};
type Revenue={kind:string;count:number;gross:number;refunds:number;total:number;tax:number;gst:number};
export type Transfer={allocationId:string;reference:string;amount:number;recordedAt:string};
type PayoutRow=Omit<Allocation,'kind'>&{kind:Allocation['kind']|'coordinator';recipient?:string;amount:number;redirected:number;effectiveBps:number};
export type PayoutReport={month:string;revenue:Revenue[];gross:number;refunds:number;tax:number;gst:number;net:number;refundShortfall:number;
  coordinatorAllocation:number;distributable:number;
  taxBps:number;gstBps:number;coordinatorEarned:number;coordinatorReversed:number;coordinatorPaid:number;coordinatorShortfall:number;
  rows:PayoutRow[];reserve:number;transfers:Transfer[]};

// Older locked reports stored the coordinator amount as a row. Keep their actual amounts and transfers.
export function distributionReport(report:PayoutReport):PayoutReport{
  const coordinatorAllocation=report.coordinatorAllocation??report.rows.find(row=>row.id==='coordinators')?.amount??0;
  const distributable=report.distributable??Math.max(0,report.net-coordinatorAllocation);
  const rows=report.rows.filter(row=>row.id!=='coordinators').map(row=>({
    ...row,effectiveBps:distributable?Math.floor(row.amount*10000/distributable):0,
  }));
  const reserve=rows.find(row=>row.kind==='reserve');
  if(reserve&&distributable)reserve.effectiveBps+=10000-rows.reduce((total,row)=>total+row.effectiveBps,0);
  return {...report,coordinatorAllocation,distributable,rows};
}

const sources=[
  ['Internship certificates',payments,'payment.refund'],
  ['Skill certificates',examPayments,'exam.payment_refund'],
  ['Certificate date edits',certificateDatePayments,'certificate.date_edit_refund'],
  ['Virtual Lab Senior access',labPayments,'lab.payment_refund'],
] as const;
async function revenueFor(month:string,taxBps:number,gstBps:number){
  const {start,end}=monthBounds(month),range={$gte:start,$lt:end};
  const inMonth=(field:string)=>({$and:[{$gte:[field,start]},{$lt:[field,end]}]});
  const deduction=(field:string,bps:number)=>({$floor:{$add:[{$multiply:[field,bps/10000]},0.5]}});
  const gst=(field:string)=>({$min:[{$subtract:[field,deduction(field,taxBps)]},deduction(field,gstBps)]});
  return Promise.all(sources.map(async ([kind,model,refundAction]):Promise<Revenue>=>{
    const [row]=await model.aggregate([
      {$match:{testMode:{$ne:true},amountInPaise:{$gt:0},status:{$in:['paid','needs_review','refunded']}}},
      {$set:{capturedAt:{$ifNull:['$verifiedAt','$createdAt']}}},
      {$match:{$or:[{capturedAt:range},{refundedAt:{$gte:start}}]}},
      {$lookup:{from:audits.collection.name,let:{target:{$toString:'$_id'}},as:'refundHistory',pipeline:[
        {$match:{action:refundAction,createdAt:{$lt:end},$expr:{$eq:['$targetId','$$target']}}},
        {$group:{_id:null,through:{$max:'$metadata.refundAmount'},
          before:{$max:{$cond:[{$lt:['$createdAt',start]},'$metadata.refundAmount',0]}}}},
      ]}},
      {$set:{refundHistory:{$first:'$refundHistory'}}},
      {$set:{collected:{$cond:[inMonth('$capturedAt'),'$amountInPaise',0]},
        returned:{$max:[0,{$subtract:[
          {$cond:[inMonth('$refundedAt'),{$ifNull:['$refundAmount',{$cond:[{$eq:['$status','refunded']},'$amountInPaise',0]}]},
            {$ifNull:['$refundHistory.through',0]}]},
          {$ifNull:['$refundHistory.before',0]},
        ]}]}}},
      {$group:{_id:null,count:{$sum:{$cond:[inMonth('$capturedAt'),1,0]}},
        gross:{$sum:'$collected'},refunds:{$sum:'$returned'},
        tax:{$sum:{$subtract:[deduction('$collected',taxBps),deduction('$returned',taxBps)]}},
        gst:{$sum:{$subtract:[gst('$collected'),gst('$returned')]}},
      }},
    ]);
    return {kind,count:row?.count??0,gross:row?.gross??0,refunds:row?.refunds??0,
      total:(row?.gross??0)-(row?.refunds??0),tax:row?.tax??0,gst:row?.gst??0};
  }));
}

async function coordinatorFor(month:string){
  const {start,end}=monthBounds(month),range={$gte:start,$lt:end};
  const [earned,reversed,paid]=await Promise.all([
    referralRewards.aggregate([{$match:{testMode:{$ne:true},earnedAt:range}},{$group:{_id:null,amount:{$sum:'$amountPaise'}}}]),
    referralRewards.aggregate([{$match:{testMode:{$ne:true},reversedAt:range}},{$group:{_id:null,amount:{$sum:'$amountPaise'}}}]),
    coordinatorPayouts.aggregate([{$match:{testMode:{$ne:true},month}},{$group:{_id:null,amount:{$sum:'$amountPaise'}}}]),
  ]);
  return {coordinatorEarned:earned[0]?.amount??0,coordinatorReversed:reversed[0]?.amount??0,coordinatorPaid:paid[0]?.amount??0};
}

export async function buildPayoutReport(month:string,settings:PayoutSettings):Promise<PayoutReport>{
  const {taxBps,gstBps,allocations}=settings;
  const [revenue,coordinator,employees]=await Promise.all([
    revenueFor(month,taxBps,gstBps),coordinatorFor(month),
    users.find({_id:{$in:allocations.flatMap(row=>row.userId?[row.userId]:[])},role:'employee',accountStatus:'active'})
      .select('fullName employeeUpiId').lean(),
  ]);
  const employeesById=new Map(employees.map(employee=>[String(employee._id),employee]));
  const gross=revenue.reduce((total,row)=>total+row.gross,0);
  const refunds=revenue.reduce((total,row)=>total+row.refunds,0);
  const tax=revenue.reduce((total,row)=>total+row.tax,0);
  const gst=revenue.reduce((total,row)=>total+row.gst,0);
  const balance=gross-refunds-tax-gst;
  const net=Math.max(0,balance);
  const commission=Math.max(0,coordinator.coordinatorEarned-coordinator.coordinatorReversed);
  const coordinatorAmount=Math.min(net,commission);
  const pool=net-coordinatorAmount;
  const weight=Math.max(10000,allocations.reduce((total,row)=>total+row.percentBps,0));
  const rows:PayoutRow[]=allocations.map(row=>{
    const employee=row.userId?employeesById.get(row.userId):undefined;
    const upiId=row.kind==='employee'?employee?.employeeUpiId:row.upiId;
    const amount=Math.floor(pool*row.percentBps/weight);
    return {...row,upiId,recipient:employee?.fullName,amount,redirected:0,effectiveBps:0};
  });
  const maintenance=rows.find(row=>row.kind==='maintenance')!;
  const reserve=rows.find(row=>row.kind==='reserve')!;
  reserve.amount+=pool-rows.reduce((total,row)=>total+row.amount,0);
  const vacant=rows.reduce((amount,row)=>{
    if((row.kind==='founder'||row.kind==='employee')&&!row.upiId){row.redirected=row.amount;row.amount=0;}
    return amount+row.redirected;
  },0);
  const split=maintenance.percentBps+reserve.percentBps;
  const maintenanceExtra=Math.floor(vacant*(split?maintenance.percentBps/split:0.5));
  maintenance.amount+=maintenanceExtra;
  reserve.amount+=vacant-maintenanceExtra;
  return distributionReport({month,revenue,gross,refunds,tax,gst,net,refundShortfall:Math.max(0,-balance),taxBps,gstBps,...coordinator,
    coordinatorAllocation:coordinatorAmount,distributable:pool,coordinatorShortfall:commission-coordinatorAmount,rows,reserve:reserve.amount,transfers:[]});
}
