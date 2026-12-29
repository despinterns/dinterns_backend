import {randomInt} from 'node:crypto';
import {config} from './config.js';
import {emailOtps} from './models.js';
import {duplicate,ensure,equal,hmac} from './http.js';
import {sendMail} from './email.js';
import {getMailProvider,routingState} from './mail-routing.js';

type Purpose='signup'|'reset'|'profile-reset';
const otpDigest=(purpose:Purpose,email:string,code:string)=>hmac(config.JWT_REFRESH_SECRET,'email-otp:'+purpose+':'+email+':'+code);
const invalid='Invalid or expired email code. Request a new code and try again.';

export async function issueEmailOtp(purpose:Purpose,email:string,binding?:string){
  const category=purpose==='signup'?'verify':'passwordReset';
  const state=await routingState();
  const provider=state.routes[category];
  ensure(getMailProvider(provider)?.key,503,'Email verification is temporarily unavailable');
  const code=String(randomInt(1_000_000)).padStart(6,'0');
  const now=new Date(),digest=otpDigest(purpose,email,code);
  let row;
  try{
    row=await emailOtps.findOneAndUpdate({email,purpose,sentAt:{$lte:new Date(now.getTime()-60_000)}},{$set:{
      email,purpose,digest,attempts:0,sentAt:now,expiresAt:new Date(now.getTime()+600_000),binding:binding??'',
    },$unset:{usedAt:1}},{upsert:true,new:true});
  }catch(error){if(!duplicate(error,'email'))throw error;
    ensure(purpose!=='profile-reset',429,'Please wait a minute before requesting another code.');
    return;}
  const signup=purpose==='signup';
  const response=await sendMail({sender:'verify',category,fromLocal:state.senders[category],to:email,subject:signup?'Verify your DInterns email':'Reset your DInterns password',
    mail:{code,lines:[signup?'Enter this code on the DInterns registration page to create your account.':'Enter this code on the DInterns password reset page.',
      'This code expires in 10 minutes. If you did not request it, you can ignore this email.']}},'dinterns-otp/'+row._id+'/'+now.getTime(),provider);
  if(!response.ok){
    await emailOtps.deleteOne({_id:row._id,digest});
    console.warn('Email provider declined OTP delivery',response.status??'unavailable');
    if(signup||purpose==='profile-reset')ensure(false,503,'The email code could not be sent. Please try again.');
  }
}
export async function checkEmailOtp(purpose:Purpose,email:string,code:string,binding=''){
  const digest=otpDigest(purpose,email,code);
  const row=await emailOtps.findOneAndUpdate({email,purpose,binding,usedAt:{$exists:false},expiresAt:{$gt:new Date()},attempts:{$lt:5}},
    {$inc:{attempts:1}},{new:true}).lean();
  ensure(row&&equal(row.digest,digest),400,invalid);
  return {_id:row._id,digest};
}
export async function consumeEmailOtp(row:{_id:unknown;digest:string}){
  const result=await emailOtps.updateOne({_id:row._id,digest:row.digest,usedAt:{$exists:false},expiresAt:{$gt:new Date()}},{$set:{usedAt:new Date()}});
  ensure(result.modifiedCount===1,400,invalid);
}
