import {brevoCompatible,emailRetryWindow,paymentAmount,sendMail,type MailContent} from './email.js';
import {address,enabledMailProviders,resolveMailRoute} from './mail-routing.js';
import {coordinatorPayouts} from './models.js';

type ReceiptInput={
  name:string;role:'Employee'|'Co-founder'|'College Coordinator';amount:number;reference:string;
  month:string;recordedAt:Date|string;label?:string;
};
export function payoutReceipt(input:ReceiptInput){
  const month=new Date(input.month+'-01').toLocaleDateString('en-IN',{month:'long',year:'numeric',timeZone:'Asia/Kolkata'});
  const date=new Date(input.recordedAt).toLocaleString('en-IN',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Kolkata'});
  const amount=paymentAmount(input.amount);
  const href=input.role==='Employee'?'/employee/overview':input.role==='College Coordinator'?'/coordinator':undefined;
  const details:[string,string][]=[['Amount paid',amount],['Role',input.role]];
  if(input.label&&input.label!==input.role)details.push(['Allocation',input.label]);
  details.push(['Payout month',month],['Recorded on',date+' IST'],['Payment method','UPI'],['Transaction ID',input.reference]);
  const mail:MailContent={
    name:input.name,lines:['DInterns has recorded a UPI payment of '+amount+' to you. Please keep this receipt for your records.'],
    details,note:'If the credit is missing or any detail looks incorrect, contact '+address('support')+' with the transaction ID above.',
    ...(href?{href,action:'View payout history'}:{}),
  };
  return {subject:'DInterns payout receipt for '+month,mail};
}

export async function deliverNextPayoutEmail(){
  if(!enabledMailProviders.length)return;
  const route=await resolveMailRoute('coordinatorPayouts');
  const providerExpression={$ifNull:['$emailProvider',{$cond:[{$gt:['$emailAttempts',0]},'resend',route]}]};
  const now=new Date();
  const payout=await coordinatorPayouts.findOneAndUpdate(
    {emailStatus:'pending',emailNextAt:{$lte:now},$expr:{$in:[providerExpression,enabledMailProviders]}},
    [{$set:{emailProvider:providerExpression,emailNextAt:new Date(now.getTime()+60_000),
      emailFirstAt:{$ifNull:['$emailFirstAt',now]},emailAttempts:{$add:['$emailAttempts',1]}}}],
    {new:true,sort:{emailNextAt:1}},
  ).lean();
  if(!payout)return;
  const lease={_id:payout._id,emailStatus:'pending',emailAttempts:payout.emailAttempts};
  const provider=payout.emailProvider??'resend';
  if(now.getTime()-new Date(payout.emailFirstAt).getTime()>=emailRetryWindow(provider)){
    await coordinatorPayouts.updateOne(lease,{$set:{emailStatus:'failed',emailRetryExpired:true}});
    return;
  }
  const receipt=payoutReceipt({name:payout.recipientName,role:'College Coordinator',amount:payout.amountPaise,
    month:payout.month,reference:payout.reference,recordedAt:payout.createdAt});
  const result=await sendMail({sender:'payments',category:'coordinatorPayouts',to:payout.emailTo,...receipt},'coordinator-payout/'+payout._id,provider);
  if(result?.ok){
    await coordinatorPayouts.updateOne(lease,{$set:{emailStatus:'sent'},$unset:{emailFailureStatus:1,emailRetryExpired:1}});
    return;
  }
  if([400,401,403,422].includes(result?.status??0)){
    await coordinatorPayouts.updateOne(lease,{$set:{emailStatus:'failed',emailFailureStatus:result.status}});
    return;
  }
  const delay=Math.min(brevoCompatible(provider)?5:60,2**Math.min(6,payout.emailAttempts))*60_000;
  await coordinatorPayouts.updateOne(lease,{$set:{emailFailureStatus:result.status??0,emailNextAt:new Date(Date.now()+delay)}});
}

export function startPayoutEmailWorker(){
  if(!enabledMailProviders.length)return ()=>{};
  const run=()=>{void deliverNextPayoutEmail().catch(()=>console.error('Coordinator payout email processing failed'));};
  const timer=setInterval(run,10_000);
  timer.unref();
  run();
  return ()=>clearInterval(timer);
}
