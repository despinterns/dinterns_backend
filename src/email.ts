import {config} from './config.js';
import {emailOutbox,users} from './models.js';

const logo='https://res.cloudinary.com/rrglr4rn/image/upload/v1795752873/logo.png';
const addresses={
  verify:'verifyotp',info:'info',internships:'internships',certificates:'certificates',support:'support',contact:'contact',payments:'payments',
} as const;
export type MailSender=keyof typeof addresses;
export type MailContent={lines:string[];name?:string;code?:string;href?:string;action?:string;headers?:Record<string,string>;threadMessage?:string};
type Mail={sender:MailSender;to:string;subject:string;mail:MailContent};

const html=(value:string)=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));
const names={verify:'DInterns Verification',info:'DInterns',internships:'DInterns Internships',certificates:'DInterns Certificates',support:'DInterns Support',contact:'DInterns',payments:'DInterns Payments'};
export const mailConfigured=Boolean(config.RESEND_API_KEY);
export const paymentAmount=(paise:number)=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(paise/100);

function render(email:Mail){
  const {subject,mail,sender,to}=email;
  const url=mail.href?new URL(mail.href,config.PUBLIC_SITE_URL).href:'';
  const greeting=mail.name?'Hi '+mail.name+',':'Hi,';
  const content=mail.lines.map(line=>'<p style="margin:0 0 16px">'+html(line).replace(/\r?\n/g,'<br>')+'</p>').join('');
  const code=mail.code?'<p style="margin:22px 0;background:#eef4ff;border:1px solid #dbe8ff;border-radius:12px;padding:16px;text-align:center;font-size:28px;font-weight:700;letter-spacing:7px;color:#1749ae">'+html(mail.code)+'</p>':'';
  const button=url&&mail.action?'<p style="margin:24px 0 0"><a href="'+html(url)+'" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;padding:12px 20px;font-weight:bold">'+html(mail.action)+'</a></p>':'';
  return {
    from:names[sender]+' <'+addresses[sender]+'@dinterns.online>',to:[to],subject,
    headers:mail.headers,tags:mail.threadMessage?[{name:'support_message',value:mail.threadMessage}]:undefined,
    text:[greeting,...mail.lines,mail.code,url].filter(Boolean).join('\n\n'),
    html:'<!doctype html><html lang="en"><body style="margin:0;background:#f3f6fb;color:#152543;font:16px/1.55 Arial,sans-serif"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:28px 12px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#fff;border:1px solid #dce5f3;border-radius:14px"><tr><td style="padding:22px 26px;border-bottom:1px solid #e1e9f6"><img src="'+logo+'" width="44" height="44" alt="DInterns logo" style="vertical-align:middle;margin-right:10px"><strong style="font-size:21px;color:#142a54">DInterns</strong></td></tr><tr><td style="padding:26px"><h1 style="font-size:24px;line-height:1.25;margin:0 0 18px">'+html(subject)+'</h1><p style="margin:0 0 12px">'+html(greeting)+'</p>'+content+code+button+'</td></tr><tr><td style="padding:16px 26px;border-top:1px solid #e1e9f6;color:#526380;font-size:13px">DInterns · <a style="color:#1749ae" href="'+html(config.PUBLIC_SITE_URL)+'">dinterns.online</a></td></tr></table></td></tr></table></body></html>',
  };
}
async function deliverMail(path:string,payload:unknown,idempotencyKey:string){
  return await fetch('https://api.resend.com/emails'+path,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),
    headers:{Authorization:'Bearer '+config.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':idempotencyKey},
    body:JSON.stringify(payload),
  }).catch(()=>null);
}
export async function sendMail(email:Mail,idempotencyKey:string){
  const response=await deliverMail('',render(email),idempotencyKey);
  if(response)await response.body?.cancel().catch(()=>undefined);
  return {ok:Boolean(response?.ok),status:response?.status};
}
export async function sendMailBatch(emails:Mail[],idempotencyKey:string){
  const response=await deliverMail('/batch',emails.map(render),idempotencyKey);
  if(!response?.ok){
    if(response)await response.body?.cancel().catch(()=>undefined);
    return {ok:false,status:response?.status};
  }
  const result=await response.json().catch(()=>null);
  const ok=Array.isArray(result?.data)&&result.data.length===emails.length&&result.data.every((item:unknown)=>
    item!==null&&typeof item==='object'&&'id' in item&&typeof item.id==='string'&&Boolean(item.id));
  return {ok,status:ok?response.status:undefined};
}
export async function queueMail(userId:unknown,sender:MailSender,subject:string,mail:MailContent){
  const user=await users.findById(userId).select('email fullName emailVerified').lean();
  if(!user?.email||!user.emailVerified)return;
  await queueAddressMail(user.email,sender,subject,{name:user.fullName,...mail});
}
export async function queueAddressMail(to:string,sender:MailSender,subject:string,mail:MailContent){
  return emailOutbox.create({sender,to,subject,mail,status:'pending',nextAt:new Date(),attempts:0});
}
export async function deliverNextEmail(){
  if(!mailConfigured)return false;
  const now=new Date();
  const row=await emailOutbox.findOneAndUpdate({status:'pending',nextAt:{$lte:now}},[
    {$set:{nextAt:new Date(now.getTime()+60_000),firstAt:{$ifNull:['$firstAt',now]},attempts:{$add:['$attempts',1]}}},
  ],{new:true,sort:{nextAt:1}}).lean();
  if(!row)return false;
  const filter={_id:row._id,status:'pending',attempts:row.attempts};
  const expired=now.getTime()-new Date(row.firstAt).getTime()>=23*60*60*1000;
  const result=expired?null:await sendMail({sender:row.sender,to:row.to,subject:row.subject,mail:row.mail},'dinterns-email/'+row._id);
  if(result?.ok)await emailOutbox.updateOne(filter,{$set:{status:'sent'}});
  else if(expired||[400,401,403,422].includes(result?.status??0))await emailOutbox.updateOne(filter,{$set:{status:'failed'}});
  else await emailOutbox.updateOne(filter,{$set:{nextAt:new Date(Date.now()+Math.min(60,2**row.attempts)*60_000)}});
  return true;
}
export function startEmailWorker(){
  if(!mailConfigured)return ()=>{};
  let running=false;
  async function run(){
    if(running)return;
    running=true;
    try{for(let sent=0;sent<12;sent++){if(!await deliverNextEmail())break;await new Promise(resolve=>setTimeout(resolve,550));}}
    catch{console.error('DInterns email queue processing failed');}
    finally{running=false;}
  }
  const timer=setInterval(()=>void run(),5000);
  timer.unref();void run();
  return ()=>clearInterval(timer);
}
