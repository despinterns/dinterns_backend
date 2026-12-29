import {Router} from 'express';
import {z} from 'zod';
import {config} from './config.js';
import {audit,duplicate,ensure,send} from './http.js';
import {mailRoutingSettings,transaction} from './models.js';

export const mailCategories={
  verify:'Signup verification',
  passwordReset:'Password reset',
  support:'Support replies',
  contact:'Contact replies',
  internships:'Internship approvals, offer letters and reminders',
  certificates:'Certificates and certificate updates',
  payments:'Payment confirmations',
  companyPayouts:'Employee and co-founder payouts',
  coordinatorPayouts:'Coordinator payouts',
  info:'Admin Send Mail',
  custom:'Custom Mail',
  ticketInfo:'Ticket replies (alternate sender)',
} as const;
export type MailCategory=keyof typeof mailCategories;
const categories=Object.keys(mailCategories) as MailCategory[];
const providerId=z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const profile=z.object({
  id:providerId.refine(id=>id!=='resend'&&id!=='brevo'),
  name:z.string().trim().min(1).max(60),
  adapter:z.enum(['resend','brevo']),
  url:z.url().refine(value=>{
    const url=new URL(value);
    return url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash;
  }),
  keyEnv:z.string().regex(/^MAIL_PROVIDER_[A-Z][A-Z0-9_]*_KEY$/),
}).strict();
const profiles=z.array(profile).max(20).refine(rows=>new Set(rows.map(row=>row.id)).size===rows.length);
type MailProvider={id:string;name:string;adapter:'resend'|'brevo';url:string;key:string};
const builtIn:MailProvider[]=[
  {id:'resend',name:'Resend',adapter:'resend',url:'https://api.resend.com/emails',key:config.RESEND_API_KEY},
  {id:'brevo',name:'Brevo',adapter:'brevo',url:'https://api.brevo.com/v3/smtp/email',key:config.BREVO_API_KEY},
];
const extras=profiles.parse(JSON.parse(config.MAIL_PROVIDERS_JSON||'[]'));
const providers=new Map<string,MailProvider>([...builtIn,...extras.map(row=>({
  id:row.id,name:row.name,adapter:row.adapter,url:row.url.replace(/\/$/,''),key:process.env[row.keyEnv]?.trim()??'',
}))].map(row=>[row.id,row]));
export const getMailProvider=(id:string)=>providers.get(id);
export const enabledMailProviders=[...providers.values()].filter(provider=>provider.key).map(provider=>provider.id);
const resendCategories:MailCategory[]=['verify','passwordReset','support','contact','ticketInfo'];
const defaults=Object.fromEntries(categories.map(category=>[
  category,resendCategories.includes(category)||!config.BREVO_API_KEY?'resend':'brevo',
])) as Record<MailCategory,string>;

export const systemSenders=['verifyotp','info','internships','certificates','support','contact','payments'];
export type Mailbox={local:string;accounts:string[]};
const senderDefaults:Record<MailCategory,string>={
  verify:'verifyotp',passwordReset:'verifyotp',support:'support',contact:'contact',internships:'internships',
  certificates:'certificates',payments:'payments',companyPayouts:'payments',coordinatorPayouts:'payments',info:'info',ticketInfo:'info',custom:''
};
export const address=(local:string)=>local+'@'+config.MAIL_DOMAIN;
export async function routingState(){
  const row=await mailRoutingSettings.findById('main').lean();
  const mailboxes:Mailbox[]=row?.mailboxes??systemSenders.map(local=>({local,accounts:[]}));
  return {mailboxes,senders:{...senderDefaults,broadcast:'info',...row?.senders} as Record<MailCategory|'broadcast',string>,
    revision:row?.revision??0,routes:{...defaults,...row?.routes} as Record<MailCategory,string>};
}
export async function senderFor(category:Exclude<MailCategory,'custom'>|'broadcast'){
  return address((await routingState()).senders[category]);
}
export async function resolveMailRoute(category:MailCategory){
  return (await routingState()).routes[category];
}
export async function mailRouteAvailable(category:MailCategory){
  return Boolean(getMailProvider(await resolveMailRoute(category))?.key);
}
export function queuedMailProvider(routes:Record<MailCategory,string>){
  return {$ifNull:['$provider',{$switch:{
    branches:categories.map(category=>({
      case:{$eq:[{$ifNull:['$category','$sender']},category]},then:routes[category],
    })),
    default:'resend',
  }}]};
}

const routingInput=z.object({
  revision:z.number().int().nonnegative(),
  routes:z.record(z.enum(categories),providerId),
  senders:z.record(z.enum([...categories,'broadcast'] as const),z.string()).optional(),
}).strict();
export const adminMailRouting=Router();
adminMailRouting.use((req,_res,next)=>{
  ensure(req.account.role==='admin',403,'Only administrators can manage email routing');
  next();
});
adminMailRouting.get('/',async(_req,res)=>{
  const state=await routingState();
  const {mailboxes,...settings}=state;
  send(res,{...settings,domain:config.MAIL_DOMAIN,addresses:mailboxes.map(box=>box.local),categories:categories.map(id=>({id,label:mailCategories[id]})),
    providers:[...providers.values()].map(({id,name,key})=>({id,name,available:Boolean(key)}))});
});
adminMailRouting.patch('/',async(req,res)=>{
  const {routes,revision,senders}=routingInput.parse(req.body);
  for(const id of Object.values(routes))ensure(getMailProvider(id)?.key,400,'Choose a configured provider for every email category');
  try{
    await transaction(async()=>{
      if(senders){
        const state=await routingState();
        ensure(state.revision===revision,409,'Mail settings changed. Reload and try again.');
        for(const id of Object.keys(state.senders) as (MailCategory|'broadcast')[]){
          ensure(id==='custom'?senders[id]==='':state.mailboxes.some(box=>box.local===senders[id]),400,'Choose an existing sender for each category');
        }
      }
      const result=await mailRoutingSettings.updateOne({_id:'main',revision},{$set:{routes,...(senders?{senders}:{})},$inc:{revision:1}},{upsert:revision===0});
      ensure(result.matchedCount||result.upsertedCount,409,'Mail routing changed. Reload the settings and try again');
      await audit(req.account._id,'settings.mail_routing','main',{routes,senders});
    });
  }catch(error){
    if(duplicate(error))ensure(false,409,'Mail routing changed. Reload the settings and try again');
    throw error;
  }
  send(res,{routes,senders,revision:revision+1});
});
