import {mailDays,previouslyRemoved,removeThreads} from './mail-retention.js';
import {createHmac} from 'node:crypto';
import {Router,type Request,type Response} from 'express';
import {z} from 'zod';
import {config} from './config.js';
import {tickets,emailOutbox,supportMailMessages,supportMailThreads,transaction} from './models.js';
import {audit,duplicate,ensure,equal,escaped,HttpError,key,oid,send,string} from './http.js';
import {queueAddressMail} from './email.js';
import {senderFor,address as localAddress,mailRouteAvailable} from './mail-routing.js';

const mailboxes=[localAddress('contact'),localAddress('support')] as const;
const mailbox=z.enum(mailboxes);
const timeWindow=300;
const providerId=z.uuid();
const messageIds=(value:string|undefined)=>(value?.match(/<[^\s<>]{1,250}>/g)??[]).slice(-30);
const mailboxAddress=(value:string)=>{
  const address=value.match(/<([^<>]+)>$/)?.[1]??value;
  const result=z.email().safeParse(address.trim().toLowerCase());
  return result.success?result.data:undefined;
};
const emailWebhook=z.object({type:z.string(),data:z.unknown()});
const inboundRecipients=z.object({
  to:z.array(z.string()),cc:z.array(z.string()).nullish(),bcc:z.array(z.string()).nullish(),
  received_for:z.array(z.string()).nullish(),
});
const inboundEvent=inboundRecipients.extend({email_id:providerId});
const inboxEmail=z.object({
  from:z.string(),to:z.array(z.string()),subject:z.string().nullish(),created_at:z.iso.datetime({offset:true}),
  message_id:z.string().nullish(),headers:z.record(z.string(),z.union([z.string(),z.array(z.string())])).nullish(),
  reply_to:z.array(z.string()).nullish(),text:z.string().nullish(),html:z.string().nullish(),
  attachments:z.array(z.object({id:providerId,filename:z.string().nullish(),size:z.number().nullish()})).nullish(),
});
const sentEvent=z.object({
  email_id:providerId,message_id:z.string().nullish(),tags:z.union([z.record(z.string(),z.string()),z.array(z.object({name:z.string(),value:z.string()}))]).nullish(),
});
function plainText(html:string){
  return html.slice(0,500_000).replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'')
    .replace(/<br\s*\/?>|<\/(?:div|p|li|tr|h[1-6])\s*>/gi,'\n')
    .replace(/<[^>]*>/g,'')
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g,(_,entity:string)=>({'amp':'&','lt':'<','gt':'>','quot':'"','apos':"'",'nbsp':' ','#39':"'"})[entity]??'')
    .trim();
}
function verifyWebhook(req:Request){
  ensure(config.RESEND_WEBHOOK_SECRET,503,'Resend webhook is not configured');
  const id=req.get('svix-id'),timestamp=req.get('svix-timestamp'),signature=req.get('svix-signature');
  ensure(id&&timestamp&&/^\d{1,12}$/.test(timestamp)&&signature&&Buffer.isBuffer(req.body),400,'Invalid Resend signature');
  ensure(Math.abs(Math.floor(Date.now()/1000)-Number(timestamp))<=timeWindow,400,'Invalid Resend timestamp');
  const secret=Buffer.from(config.RESEND_WEBHOOK_SECRET.slice(6),'base64');
  const expected=createHmac('sha256',secret).update(id+'.'+timestamp+'.').update(req.body).digest('base64');
  ensure(signature.split(/\s+/).some(value=>value.startsWith('v1,')&&equal(value.slice(3),expected)),400,'Invalid Resend signature');
  let payload:unknown;
  try{payload=JSON.parse(req.body.toString('utf8'));}catch{throw new HttpError(400,'Invalid Resend payload');}
  return emailWebhook.parse(payload);
}
async function getResend(path:string){
  ensure(config.RESEND_INBOUND_API_KEY,503,'Resend inbox access is not configured');
  const response=await fetch('https://api.resend.com'+path,{
    headers:{Authorization:'Bearer '+config.RESEND_INBOUND_API_KEY},redirect:'error',signal:AbortSignal.timeout(10_000),
  }).catch(()=>null);
  if(response&&!response.ok)await response.body?.cancel().catch(()=>undefined);
  ensure(response?.ok,502,'Resend inbox is temporarily unavailable');
  return response.json();
}
async function importIncoming(id:string,summary:z.infer<typeof inboundRecipients>){
  const recipients=[...summary.to,...(summary.cc??[]),...(summary.bcc??[]),...(summary.received_for??[])].map(mailboxAddress);
  const address=mailboxes.find(mailbox=>recipients.includes(mailbox));
  if(!address||await previouslyRemoved(id)||await supportMailMessages.exists({providerId:id}))return false;
  const email=inboxEmail.parse(await getResend('/emails/receiving/'+id+'?html_format=cid'));
  const from=mailboxAddress(email.from);
  if(!from)return false;
  await storeIncoming(address,from,id,email);
  return true;
}
export async function resendWebhook(req:Request,res:Response){
  const event=verifyWebhook(req);
  if(event.type==='email.sent'){
    const result=sentEvent.parse(event.data);
    const tag=Array.isArray(result.tags)?result.tags.find(tag=>tag.name==='support_message')?.value:result.tags?.support_message;
    const id=oid.safeParse(tag),messageId=messageIds(result.message_id??undefined)[0];
    if(id.success&&messageId)await supportMailMessages.updateOne({_id:id.data,direction:'outgoing'},{$set:{providerId:result.email_id,messageId}});
  }
  if(event.type==='email.received'){
    const result=inboundEvent.parse(event.data);
    await importIncoming(result.email_id,result);
  }
  send(res,{received:true});
}
async function storeIncoming(address:string,from:string,providerId:string,email:z.infer<typeof inboxEmail>){
  const headers=Object.fromEntries(Object.entries(email.headers??{}).map(([name,value])=>[name.toLowerCase(),Array.isArray(value)?value.join(' '):value]));
  const references=Array.from(new Set([...messageIds(headers.references),...messageIds(headers['in-reply-to'])])).slice(-30);
  const messageId=messageIds(email.message_id??headers['message-id'])[0];
  const replyTo=email.reply_to?.map(mailboxAddress).find(Boolean)??from;
  const subject=email.subject?.replace(/[\r\n]+/g,' ').trim().slice(0,500)||'(No subject)';
  const body=(email.text?.trim()||plainText(email.html??'')).slice(0,200_000);
  const preview=body.replace(/\s+/g,' ').slice(0,180);
  const when=new Date(email.created_at);
  try{
    await transaction(async()=>{
      if(await previouslyRemoved(providerId)||await supportMailMessages.exists({providerId}))return;
      // A matching inbound mail pauses a deadline. Keep the mail body in the staff inbox.
      const reference=subject.match(/\bDI-T-[0-9a-f]{12}\b/i)?.[0].toUpperCase();
      if(reference && !headers['auto-submitted']?.startsWith('auto-')){
        await tickets.updateOne({ticketId:reference,email:from,status:'Awaiting Student Reply',
          autoCloseStartedAt:{$lte:when},autoCloseAt:{$gt:when}},
          {$set:{status:'In Progress'},$unset:{autoCloseAt:1,autoCloseStartedAt:1}});
      }
      const referencesQuery=[{messageId:{$in:references}},...(messageId?[{references:messageId}]:[])];
      const matches=await supportMailMessages.find({$or:referencesQuery}).select('threadId').limit(60).lean();
      const thread=matches.length&&await supportMailThreads.findOne({_id:{$in:matches.map(match=>match.threadId)},mailbox:address,
        contact:{$in:[from,replyTo]}}).sort({lastAt:-1});
      const target=thread||await supportMailThreads.create({mailbox:address,contact:replyTo,displayFrom:email.from,subject,preview,lastAt:when,unread:true});
      const item=await supportMailMessages.create({
        threadId:target._id,direction:'incoming',from:email.from,replyTo,to:email.to,subject,body,providerId,messageId,references,sentAt:when,
        attachments:email.attachments?.slice(0,100)??[],
      });
      const summary=when>=new Date(target.lastAt)?{lastAt:when,preview,displayFrom:email.from}:{};
      await supportMailThreads.updateOne({_id:target._id},{$set:{...summary,lastIncomingId:item._id,unread:true}});
    });
  }catch(error){if(!duplicate(error,'providerId'))throw error;}
}
export const adminSupportMails=Router();
adminSupportMails.get('/',async(req,res)=>{
  const query=z.object({page:z.coerce.number().int().min(1).max(10000).default(1),q:string(0,100).default(''),
    mailbox:mailbox.optional(),unread:z.literal('1').optional(),starred:z.literal('1').optional()}).parse(req.query);
  const filter:Record<string,unknown>={};
  if(query.mailbox)filter.mailbox=query.mailbox;
  if(query.unread)filter.unread=true;
  if(query.starred)filter.starred=true;
  if(query.q)filter.$or=['subject','contact','displayFrom'].map(field=>({[field]:{$regex:escaped(query.q),$options:'i'}}));
  const limit=20;
  const [items,total,retentionDays]=await Promise.all([

    supportMailThreads.find(filter).sort({lastAt:-1,_id:-1}).skip((query.page-1)*limit).limit(limit).lean(),
    supportMailThreads.countDocuments(filter),mailDays(),
  ]);
  send(res,{items,total,retentionDays,page:query.page,limit,inboundKeyConfigured:Boolean(config.RESEND_INBOUND_API_KEY),
    receivingConfigured:Boolean(config.RESEND_INBOUND_API_KEY&&config.RESEND_WEBHOOK_SECRET),
    sendingConfigured:query.mailbox?await mailRouteAvailable(query.mailbox===mailboxes[0]?'contact':'support'):
      await mailRouteAvailable('contact')||await mailRouteAvailable('support')});
});
adminSupportMails.patch('/:id/star',async(req,res)=>{
  const {starred}=z.object({starred:z.boolean()}).strict().parse(req.body);
  const result=await supportMailThreads.updateOne({_id:key(req)},{$set:{starred}});
  ensure(result.matchedCount,404,'Email thread not found');
  send(res,{starred});
});
adminSupportMails.delete('/',async(req,res)=>{
  ensure(req.account.role==='admin',403,'Administrator access required');
  const {threads}=z.object({threads:z.array(z.object({id:oid,lastAt:z.iso.datetime()}).strict()).min(1).max(20)}).strict().parse(req.body);
  const deleted=await transaction(async()=>{
    const count=await removeThreads({$or:threads.map(t=>({_id:t.id,lastAt:new Date(t.lastAt)}))},threads.length);
    await audit(req.account._id,'support_mail.delete',threads[0].id,{count});
    return count;
  });
  send(res,{deleted});
});
adminSupportMails.post('/import',async(req,res)=>{
  const {after}=z.object({after:providerId.optional()}).strict().parse(req.body);
  const query=new URLSearchParams({limit:'5'});
  if(after)query.set('after',after);
  const batch=z.object({data:z.array(inboundRecipients.extend({id:providerId})),has_more:z.boolean()})
    .parse(await getResend('/emails/receiving?'+query));
  let imported=0;
  for(const item of [...batch.data].reverse()){
    if(await importIncoming(item.id,item)){
      imported++;
      await new Promise(resolve=>setTimeout(resolve,300));
    }
  }
  send(res,{imported,next:batch.has_more?batch.data.at(-1)?.id:undefined});
});
adminSupportMails.get('/:id',async(req,res)=>{
  const thread=await supportMailThreads.findById(key(req)).lean();
  ensure(thread,404,'Email thread not found');
  const page=z.coerce.number().int().min(1).max(10000).default(1).parse(req.query.page),limit=25;
  const [items,total]=await Promise.all([
    supportMailMessages.find({threadId:thread._id}).sort({sentAt:-1,_id:-1}).skip((page-1)*limit).limit(limit)
      .select('-providerId -messageId -references').lean(),
    supportMailMessages.countDocuments({threadId:thread._id}),
  ]);
  const queued=await emailOutbox.find({_id:{$in:items.flatMap(item=>item.outboxId?[item.outboxId]:[])}}).select('status').lean();
  const statuses=new Map(queued.map(row=>[String(row._id),row.status]));
  send(res,{thread,items:items.reverse().map(item=>({...item,deliveryStatus:statuses.get(String(item.outboxId))??item.deliveryStatus})),page,total,limit});
});
adminSupportMails.patch('/:id/read',async(req,res)=>{
  const {messageId}=z.object({messageId:oid}).strict().parse(req.body);
  await supportMailThreads.updateOne({_id:key(req),lastIncomingId:messageId},{$set:{unread:false}});
  send(res,{updated:true});
});
adminSupportMails.post('/:id/reply',async(req,res)=>{
  const {body}=z.object({body:string(1,10000)}).strict().parse(req.body);
  const threadId=key(req);
  const id=await transaction(async()=>{
    const thread=await supportMailThreads.findById(threadId);
    ensure(thread,404,'Email thread not found');
    const sender=thread.mailbox.startsWith('contact@')?'contact':'support';
    ensure(await mailRouteAvailable(sender),503,'Reply email is not configured for this mailbox');
    const incoming=await supportMailMessages.findOne({threadId,direction:'incoming'}).sort({sentAt:-1,_id:-1});
    const recipient=mailboxAddress(thread.contact);
    ensure(incoming&&recipient,409,'There is no reply address for this thread');
    const subject=/^re:/i.test(thread.subject)?thread.subject:'Re: '+thread.subject;
    const now=new Date();
    const message=await supportMailMessages.create({threadId,direction:'outgoing',from:await senderFor(sender),to:[recipient],subject,body,sentAt:now});
    const headers=incoming?.messageId?{
      'In-Reply-To':incoming.messageId,References:[...new Set([...(incoming.references??[]),incoming.messageId])].slice(-15).join(' '),
    }:undefined;
    const queued=await queueAddressMail(recipient,sender,subject,{lines:[body],headers,threadMessage:String(message._id)});
    await supportMailMessages.updateOne({_id:message._id},{$set:{outboxId:queued._id}});
    await supportMailThreads.updateOne({_id:threadId},{$set:{lastAt:now,preview:body.replace(/\s+/g,' ').slice(0,180)}});
    await audit(req.account._id,'support_mail.reply',message._id,{threadId});
    return message._id;
  });
  send(res,{id,status:'pending'},201);
});
adminSupportMails.get('/messages/:id/attachments/:attachmentId',async(req,res)=>{
  const id=providerId.parse(req.params.attachmentId);
  const message=await supportMailMessages.findOne({_id:key(req),direction:'incoming','attachments.id':id}).select('providerId').lean();
  ensure(message?.providerId,404,'Attachment not found');
  const attachment=z.object({download_url:z.url()}).parse(await getResend('/emails/receiving/'+message.providerId+'/attachments/'+id));
  ensure(new URL(attachment.download_url).protocol==='https:',502,'Attachment is unavailable');
  send(res,{url:attachment.download_url});
});
