import {Router} from 'express';
import {z} from 'zod';
import {config} from './config.js';
import {duplicate,ensure,noStore,send,string} from './http.js';
import {broadcastRequests,users} from './models.js';

const segmentId=config.RESEND_BROADCAST_SEGMENT_ID;
const configured=Boolean(config.RESEND_BROADCAST_API_KEY&&segmentId);
import {senderFor} from './mail-routing.js';
const sender=async()=>'DInterns <'+await senderFor('broadcast')+'>';
const unsubscribe='{{{RESEND_UNSUBSCRIBE_URL}}}';
const uncertain='Resend has not confirmed the broadcast. Check its Broadcasts dashboard before sending this message again.';
const contact=z.object({id:z.string().min(1),email:z.email(),unsubscribed:z.boolean()});
const segment=z.object({id:z.string().min(1)});
const draft=z.object({
  subject:string(1,150).regex(/^[^\r\n]+$/,'Enter a single-line subject'),
  mode:z.enum(['text','html']),
  body:string(1,12_000),
});

async function resend(path:string,method='GET',body?:unknown){
  return fetch('https://api.resend.com'+path,{
    method,redirect:'error',signal:AbortSignal.timeout(8000),
    headers:{Authorization:'Bearer '+config.RESEND_BROADCAST_API_KEY,'Content-Type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),
  }).catch(()=>null);
}

function requireProvider(response:Response|null){
  ensure(response?.status!==429,429,'Resend is rate limiting requests or the plan limit was reached. Check Resend and try again.');
  ensure(response?.status!==401&&response?.status!==403,503,'Resend refused access. Check the Broadcast API key permissions.');
  ensure(response?.ok,502,'Could not complete the request with Resend. Check the configured segment and try again.');
}

async function providerList<T extends {id:string}>(path:string,item:z.ZodType<T>){
  const schema=z.object({data:z.array(item),has_more:z.boolean()});
  const result:T[]=[];
  const cursors=new Set<string>();
  let after='';
  for(;;){
    const query=new URLSearchParams({limit:'100',...(after?{after}:{})});
    let response=await resend(path+'?'+query);
    if(response?.status===429){
      const delay=Math.min(3000,Math.max(500,Number(response.headers.get('retry-after')||1)*1000||1000));
      await response.body?.cancel().catch(()=>undefined);
      await new Promise(resolve=>setTimeout(resolve,delay));
      response=await resend(path+'?'+query);
    }
    requireProvider(response);
    const page=schema.safeParse(await response?.json().catch(()=>null));
    ensure(page.success,502,'Resend returned an incomplete contact list');
    result.push(...page.data.data);
    if(!page.data.has_more)return result;
    after=page.data.data.at(-1)?.id??'';
    ensure(after&&!cursors.has(after),502,'Resend returned an incomplete contact list');
    cursors.add(after);
  }
}

async function audience(){
  const members=await providerList('/segments/'+segmentId+'/contacts',contact);
  const subscribed=[...new Set(members.filter(row=>!row.unsubscribed).map(row=>row.email.toLowerCase()))];
  let count=0;
  for(let offset=0;offset<subscribed.length;offset+=500){
    count+=await users.countDocuments({
      email:{$in:subscribed.slice(offset,offset+500)},emailVerified:true,accountStatus:'active',
    });
  }
  return {count,ineligible:subscribed.length-count};
}

const escapeHtml=(value:string)=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));
function renderDraft(input:z.infer<typeof draft>){
  const footer='<p style="font:13px Arial,sans-serif;color:#526482;margin:24px 0 0">You subscribed to updates from DInterns. <a href="'+unsubscribe+'">Unsubscribe</a></p>';
  if(input.mode==='html'){
    return /<\/body\s*>/i.test(input.body)?input.body.replace(/<\/body\s*>/i,closing=>footer+closing):input.body+footer;
  }
  const paragraphs=input.body.split(/\r?\n\s*\r?\n/).map(paragraph=>'<p>'+escapeHtml(paragraph).replace(/\r?\n/g,'<br>')+'</p>').join('');
  return '<!doctype html><html lang="en"><body style="margin:0;background:#f3f6fb;color:#152543;font:16px/1.55 Arial,sans-serif;padding:24px"><div style="max-width:600px;margin:auto;background:white;border:1px solid #dce8fa;border-radius:12px;padding:24px"><img src="'+config.PUBLIC_SITE_URL+'/logo.png" width="42" height="42" alt="DInterns"><h1 style="font-size:24px">'+escapeHtml(input.subject)+'</h1>'+paragraphs+footer+'</div></body></html>';
}

export const adminBroadcasts=Router();
adminBroadcasts.use((req,res,next)=>{
  noStore(res);
  ensure(req.account.role==='admin',403,'Only administrators can send broadcasts');
  next();
});
adminBroadcasts.get('/',async(_req,res)=>{
  send(res,{configured,sender:await sender(),...(configured?await audience():{count:0,ineligible:0})});
});
adminBroadcasts.post('/preview',(req,res)=>{
  send(res,{html:renderDraft(draft.strict().parse(req.body))});
});
adminBroadcasts.post('/',async(req,res)=>{
  const input=draft.extend({requestId:z.uuid(),expectedCount:z.number().int().positive()}).strict().parse(req.body);
  ensure(configured,503,'Resend Broadcasts is not configured');
  const existing=await broadcastRequests.findById(input.requestId).lean();
  if(existing?.broadcastId)return send(res,{broadcastId:existing.broadcastId});
  ensure(!existing,409,uncertain);

  const recipients=await audience();
  ensure(!recipients.ineligible,409,'The segment contains contacts without active, verified DInterns accounts. Remove those contacts in Resend before sending.');
  ensure(recipients.count===input.expectedCount,409,'The subscriber count changed. Refresh the audience and review the broadcast again.');

  try{
    await broadcastRequests.create({_id:input.requestId,expiresAt:new Date(Date.now()+90*86_400_000)});
  }catch(error){
    if(duplicate(error))ensure(false,409,uncertain);
    throw error;
  }

  const response=await resend('/broadcasts','POST',{
    name:'DInterns '+input.requestId,segment_id:segmentId,from:await sender(),subject:input.subject,
    html:renderDraft(input),...(input.mode==='text'?{text:input.body+'\n\nUnsubscribe: '+unsubscribe}:{}),send:true,
  });
  if(response&&[400,401,403,404,422,429].includes(response.status)){
    await broadcastRequests.deleteOne({_id:input.requestId});
    if([400,422].includes(response.status))ensure(false,422,'Resend rejected this broadcast. Check the content and sender before retrying.');
    requireProvider(response);
  }
  const result=z.object({id:z.uuid()}).safeParse(await response?.json().catch(()=>null));
  ensure(response?.ok&&result.success,502,uncertain);
  await broadcastRequests.updateOne({_id:input.requestId},{$set:{broadcastId:result.data.id}});
  send(res,{broadcastId:result.data.id},201);
});

async function currentContact(path:string){
  const response=await resend(path);
  if(response?.status===404)return null;
  requireProvider(response);
  const result=contact.safeParse(await response?.json().catch(()=>null));
  ensure(result.success,502,'Resend could not confirm your email preference');
  return result.data;
}

export const emailPreferences=Router();
emailPreferences.use((_req,res,next)=>{noStore(res);next();});
emailPreferences.get('/',async(req,res)=>{
  const {email,emailVerified}=req.account;
  const existing=configured?await currentContact('/contacts/'+encodeURIComponent(email)):null;
  const segments=existing&&!existing.unsubscribed?await providerList('/contacts/'+encodeURIComponent(existing.id)+'/segments',segment):[];
  send(res,{configured,emailVerified,subscribed:segments.some(item=>item.id===segmentId)});
});
emailPreferences.patch('/',async(req,res)=>{
  const {subscribe}=z.object({subscribe:z.boolean()}).strict().parse(req.body);
  ensure(configured,503,'Email subscriptions are currently unavailable');
  const {email,emailVerified}=req.account;
  const path='/contacts/'+encodeURIComponent(email);
  const membership=path+'/segments/'+segmentId;
  if(!subscribe){
    const response=await resend(membership,'DELETE');
    if(response?.status!==404)requireProvider(response);
    return send(res,{configured,emailVerified,subscribed:false});
  }
  ensure(emailVerified,409,'Verify your email address before subscribing');
  const existing=await currentContact(path);
  ensure(!existing?.unsubscribed,409,'This address was unsubscribed in Resend. Contact DInterns Support if you want to subscribe again.');
  const response=existing?await resend(membership,'POST'):
    await resend('/contacts','POST',{email,segments:[{id:segmentId}]});
  requireProvider(response);
  send(res,{configured,emailVerified,subscribed:true});
});
