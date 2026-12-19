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
const resendCategories:MailCategory[]=['verify','passwordReset','support','contact'];
const defaults=Object.fromEntries(categories.map(category=>[
  category,resendCategories.includes(category)||!config.BREVO_API_KEY?'resend':'brevo',
])) as Record<MailCategory,string>;

async function routingState(){
  const row=await mailRoutingSettings.findById('main').lean();
  return {revision:row?.revision??0,routes:{...defaults,...row?.routes} as Record<MailCategory,string>};
}
export async function resolveMailRoute(category:MailCategory){
  return (await routingState()).routes[category];
}
export async function mailRouteAvailable(category:MailCategory){
  return Boolean(getMailProvider(await resolveMailRoute(category))?.key);
}
export async function queuedMailProvider(){
  const {routes}=await routingState();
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
}).strict();
export const adminMailRouting=Router();
adminMailRouting.use((req,_res,next)=>{
  ensure(req.account.role==='admin',403,'Only administrators can manage email routing');
  next();
});
adminMailRouting.get('/',async(_req,res)=>{
  const state=await routingState();
  send(res,{...state,categories:categories.map(id=>({id,label:mailCategories[id]})),
    providers:[...providers.values()].map(({id,name,key})=>({id,name,available:Boolean(key)}))});
});
adminMailRouting.patch('/',async(req,res)=>{
  const {routes,revision}=routingInput.parse(req.body);
  for(const id of Object.values(routes))ensure(getMailProvider(id)?.key,400,'Choose a configured provider for every email category');
  try{
    await transaction(async()=>{
      const result=await mailRoutingSettings.updateOne({_id:'main',revision},{$set:{routes},$inc:{revision:1}},{upsert:revision===0});
      ensure(result.matchedCount||result.upsertedCount,409,'Mail routing changed. Reload the settings and try again');
      await audit(req.account._id,'settings.mail_routing','main',{routes});
    });
  }catch(error){
    if(duplicate(error))ensure(false,409,'Mail routing changed. Reload the settings and try again');
    throw error;
  }
  send(res,{routes,revision:revision+1});
});
