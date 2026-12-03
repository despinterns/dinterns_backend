import {brevoCompatible,emailRetryWindow,paymentAmount,sendMail} from './email.js';
import {enabledMailProviders,resolveMailRoute} from './mail-routing.js';
import {coordinatorPayouts} from './models.js';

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
    await coordinatorPayouts.updateOne(lease,{$set:{emailStatus:'failed'}});
    return;
  }
  const result=await sendMail({sender:'payments',to:payout.emailTo,subject:'Your DInterns coordinator payout',mail:{
    name:payout.recipientName,lines:['Your coordinator payout of '+paymentAmount(payout.amountPaise)+' has been recorded.',
      'Transfer reference: '+payout.reference],href:'/coordinator',action:'View Payout',
  }},'coordinator-payout/'+payout._id,provider);
  if(result?.ok){
    await coordinatorPayouts.updateOne(lease,{$set:{emailStatus:'sent'}});
    return;
  }
  if([400,401,403,422].includes(result?.status??0)){
    await coordinatorPayouts.updateOne(lease,{$set:{emailStatus:'failed'}});
    return;
  }
  const delay=Math.min(brevoCompatible(provider)?5:60,2**Math.min(6,payout.emailAttempts))*60_000;
  await coordinatorPayouts.updateOne(lease,{$set:{emailNextAt:new Date(Date.now()+delay)}});
}

export function startPayoutEmailWorker(){
  if(!enabledMailProviders.length)return ()=>{};
  const run=()=>{void deliverNextPayoutEmail().catch(()=>console.error('Coordinator payout email processing failed'));};
  const timer=setInterval(run,10_000);
  timer.unref();
  run();
  return ()=>clearInterval(timer);
}
