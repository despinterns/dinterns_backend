import {createHash} from 'node:crypto';
import {config} from './config.js';
import {emailOutbox,supportMailMessages,users} from './models.js';
import {enabledMailProviders,getMailProvider,queuedMailProvider,routingState,address,type MailCategory} from './mail-routing.js';

const logo='https://res.cloudinary.com/rrglr4rn/image/upload/v1795752873/logo.png';
export type MailSender=keyof typeof names;
import {formatAdminMessage} from './admin-mail-format.js';
export type MailContent={lines:string[];formatReply?:boolean;details?:[string,string][];note?:string;name?:string;code?:string;href?:string;action?:string;headers?:Record<string,string>;threadMessage?:string};
type Mail={fromLocal?:string;category?:MailCategory;formattedBody?:string;sender:MailSender;to:string;subject:string;mail:MailContent};
type DeliveryResult={ok:boolean;status?:number;messageId?:string};

const html=(value:string)=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));
const names={verify:'DInterns Verification',info:'DInterns',internships:'DInterns Internships',certificates:'DInterns Certificates',support:'DInterns Support',contact:'DInterns',payments:'DInterns Payments'};
// Keep retries within each provider's idempotency window.
export const brevoCompatible=(provider:string)=>getMailProvider(provider)?.adapter==='brevo';
export const emailRetryWindow=(provider:string)=>(brevoCompatible(provider)?25:23*60)*60_000;
export const paymentAmount=(paise:number)=>new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(paise/100);

function render(email:Mail){
  const {subject,mail,sender,to}=email;
  const url=mail.href?new URL(mail.href,config.PUBLIC_SITE_URL).href:'';
  const greeting=mail.name?'Hi '+mail.name+',':'Hi,';
  // Only the staff reply is Markdown. Keep ticket subjects and system notices literal.
  const reply=mail.formatReply&&mail.lines[1]?formatAdminMessage(mail.lines[1]):undefined;
  const content=email.formattedBody??mail.lines.map((line,i)=>i===1&&reply?reply.formattedBody:'<p style="margin:0 0 16px">'+html(line).replace(/\r?\n/g,'<br>')+'</p>').join('');
  const details=mail.details?.length?'<table width="100%" cellspacing="0" cellpadding="0" style="table-layout:fixed;border:1px solid #dbe7ff;border-radius:12px;background:#f5f9ff">'+
    mail.details.map(([label,value])=>'<tr><th scope="row" align="left" width="40%" style="padding:10px 12px;color:#50617b;font-size:14px;font-weight:normal">'+html(label)+
      '</th><td align="right" style="padding:10px 12px;font-weight:bold;color:#14366d;overflow-wrap:anywhere;word-break:break-word">'+html(value)+'</td></tr>').join('')+'</table>':'';
  const note=mail.note?'<p style="font-size:14px;color:#50617b;margin:18px 0 0">'+html(mail.note)+'</p>':'';
  const code=mail.code?'<p style="margin:22px 0;background:#eef4ff;border:1px solid #dbe8ff;border-radius:12px;padding:16px;text-align:center;font-size:28px;font-weight:700;letter-spacing:7px;color:#1749ae">'+html(mail.code)+'</p>':'';
  const button=url&&mail.action?'<p style="margin:24px 0 0"><a href="'+html(url)+'" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;padding:12px 20px;font-weight:bold">'+html(mail.action)+'</a></p>':'';
  return {
    from:names[sender]+' <'+address(email.fromLocal!)+'>',to:[to],subject,
    ...(mail.threadMessage?{reply_to:address(sender)}:{}),
    headers:mail.headers,tags:mail.threadMessage?[{name:'support_message',value:mail.threadMessage}]:undefined,
    text:[greeting,...mail.lines.map((line,i)=>i===1&&reply?reply.lines.join('\n\n'):line),...(mail.details??[]).map(([k,v])=>k+': '+v),mail.note,mail.code,url].filter(Boolean).join('\n\n'),
    html:'<!doctype html><html lang="en"><body style="margin:0;background:#f3f6fb;color:#152543;font:16px/1.55 Arial,sans-serif"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:28px 12px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;background:#fff;border:1px solid #dce5f3;border-radius:14px"><tr><td style="padding:22px 26px;border-bottom:1px solid #e1e9f6"><img src="'+logo+'" width="44" height="44" alt="DInterns logo" style="vertical-align:middle;margin-right:10px"><strong style="font-size:21px;color:#142a54">DInterns</strong></td></tr><tr><td style="padding:26px"><h1 style="font-size:24px;line-height:1.25;margin:0 0 18px">'+html(subject)+'</h1><p style="margin:0 0 12px">'+html(greeting)+'</p>'+content+details+note+code+button+'</td></tr><tr><td style="padding:16px 26px;border-top:1px solid #e1e9f6;color:#526380;font-size:13px">DInterns · <a style="color:#1749ae" href="'+html(config.PUBLIC_SITE_URL)+'">'+html(new URL(config.PUBLIC_SITE_URL).hostname)+'</a></td></tr></table></td></tr></table></body></html>',
  };
}
type Provider=NonNullable<ReturnType<typeof getMailProvider>>;
async function deliverResend(provider:Provider,path:string,payload:unknown,idempotencyKey:string){
  return await fetch(provider.url+path,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),
    headers:{Authorization:'Bearer '+provider.key,'Content-Type':'application/json','Idempotency-Key':idempotencyKey},
    body:JSON.stringify(payload),
  }).catch(()=>null);
}
function brevoVersion(email:Mail){
  const rendered=render(email);
  return {to:[{email:email.to}],subject:email.subject,htmlContent:rendered.html,textContent:rendered.text};
}
function brevoKey(key:string){
  const bytes=createHash('sha256').update(key).digest().subarray(0,16);
  bytes[6]=(bytes[6]&15)|64;
  bytes[8]=(bytes[8]&63)|128;
  const hex=bytes.toString('hex');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
async function deliverBrevo(provider:Provider,emails:Mail[],idempotencyKey:string):Promise<DeliveryResult>{
  const first=emails[0];
  if(!first||emails.some(email=>email.sender!==first.sender))return {ok:false,status:undefined};
  const messageVersions=emails.map(brevoVersion);
  const {to,...content}=messageVersions[0];
  const response=await fetch(provider.url,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(10_000),
    headers:{'api-key':provider.key,'Content-Type':'application/json'},
    body:JSON.stringify({
      sender:{email:address(first.fromLocal!),name:names[first.sender]},
      ...(first.mail.threadMessage?{replyTo:{email:address(first.sender)}}:{}),
      headers:{...first.mail.headers,idempotencyKey:brevoKey(idempotencyKey)},...content,
      ...(emails.length===1?{to}:{messageVersions}),
    }),
  }).catch(()=>null);
  const result=await response?.json().catch(()=>null);
  if(!response?.ok){
    const duplicate=result?.code==='duplicate_parameter'&&typeof result.message==='string'&&/idempotenc/i.test(result.message);
    return {ok:duplicate,status:response?.status};
  }
  const validId=(id:unknown)=>typeof id==='string'&&id.length>0;
  const ok=emails.length===1?validId(result?.messageId):
    Array.isArray(result?.messageIds)&&result.messageIds.length===emails.length&&result.messageIds.every(validId);
  const messageId=emails.length===1&&ok&&/^<[^<>\s]{1,250}>$/.test(result.messageId)?result.messageId:undefined;
  return {ok,status:ok?response.status:undefined,messageId};
}
export async function sendMail(email:Mail,idempotencyKey:string,providerId?:string):Promise<DeliveryResult>{
  const category=email.category??email.sender;
  if(!email.fromLocal||!providerId){
    const state=await routingState();
    email={...email,fromLocal:email.fromLocal??state.senders[category]};
    providerId??=state.routes[category];
  }
  const provider=getMailProvider(providerId);
  if(!provider?.key)return {ok:false,status:undefined};
  if(provider.adapter==='brevo')return deliverBrevo(provider,[email],idempotencyKey);
  const response=await deliverResend(provider,'',render(email),idempotencyKey);
  if(response)await response.body?.cancel().catch(()=>undefined);
  return {ok:Boolean(response?.ok),status:response?.status};
}
export async function sendMailBatch(emails:Mail[],idempotencyKey:string){
  if(!emails.length)return {ok:false,status:undefined};
  const state=await routingState();
  emails=emails.map(email=>({...email,fromLocal:state.senders[email.sender]}));
  const provider=getMailProvider(state.routes[emails[0].sender]);
  if(!provider?.key)return {ok:false,status:undefined};
  if(provider.adapter==='brevo')return deliverBrevo(provider,emails,idempotencyKey);
  const response=await deliverResend(provider,'/batch',emails.map(render),idempotencyKey);
  if(!response?.ok){
    if(response)await response.body?.cancel().catch(()=>undefined);
    return {ok:false,status:response?.status};
  }
  const result=await response.json().catch(()=>null);
  const ok=Array.isArray(result?.data)&&result.data.length===emails.length&&result.data.every((item:unknown)=>
    item!==null&&typeof item==='object'&&'id' in item&&typeof item.id==='string'&&Boolean(item.id));
  return {ok,status:ok?response.status:undefined};
}
export async function queueMail(userId:unknown,sender:MailSender,subject:string,mail:MailContent,category:MailCategory=sender){
  const user=await users.findById(userId).select('email fullName emailVerified').lean();
  if(!user?.email||!user.emailVerified)return;
  await queueAddressMail(user.email,sender,subject,{name:user.fullName,...mail},category);
}
export async function queueAddressMail(to:string,sender:MailSender,subject:string,mail:MailContent,category:MailCategory=sender){
  return emailOutbox.create({sender,to,subject,mail,category,status:'pending',nextAt:new Date(),attempts:0});
}
export async function deliverNextEmail(){
  if(!enabledMailProviders.length)return false;
  const now=new Date();
  const {routes,senders}=await routingState();
  const route=queuedMailProvider(routes);
  const senderExpression={$ifNull:['$fromLocal',{$switch:{
    branches:Object.entries(senders).map(([category,local])=>({
      case:{$eq:[{$ifNull:['$category','$sender']},category]},then:local,
    })),default:'info',
  }}]};
  const providerExpression={$cond:[
    {$and:[{$gt:['$attempts',0]},{$eq:[{$ifNull:['$provider',null]},null]}]},
    'resend',route,
  ]};
  const row=await emailOutbox.findOneAndUpdate({status:'pending',nextAt:{$lte:now},$expr:{$in:[providerExpression,enabledMailProviders]}},[
    {$set:{fromLocal:senderExpression,provider:providerExpression,nextAt:new Date(now.getTime()+60_000),firstAt:{$ifNull:['$firstAt',now]},attempts:{$add:['$attempts',1]}}},
  ],{new:true,sort:{nextAt:1}}).lean();
  if(!row)return false;
  const filter={_id:row._id,status:'pending',attempts:row.attempts};
  const provider=row.provider??'resend';
  const expired=now.getTime()-new Date(row.firstAt).getTime()>=emailRetryWindow(provider);
  const result=expired?null:await sendMail({sender:row.sender,category:row.category,fromLocal:row.fromLocal,to:row.to,subject:row.subject,mail:row.mail},'dinterns-email/'+row._id,provider);
  if(result?.ok){
    if(result.messageId&&row.mail.threadMessage)await supportMailMessages.updateOne(
      {_id:row.mail.threadMessage,outboxId:row._id,direction:'outgoing'},{$set:{messageId:result.messageId}});
    await emailOutbox.updateOne(filter,{$set:{status:'sent'},$unset:{failureStatus:1,retryExpired:1}});
  }
  else if(expired||[400,401,403,422].includes(result?.status??0))await emailOutbox.updateOne(filter,{$set:{status:'failed',retryExpired:expired,...(expired?{}:{failureStatus:result?.status??0})}});
  else await emailOutbox.updateOne(filter,{$set:{failureStatus:result?.status??0,nextAt:new Date(Date.now()+Math.min(brevoCompatible(provider)?5:60,2**row.attempts)*60_000)}});
  return true;
}
export function startEmailWorker(){
  if(!enabledMailProviders.length)return ()=>{};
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
