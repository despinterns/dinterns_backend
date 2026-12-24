import {Router,type RequestHandler} from 'express';
import mongoose from 'mongoose';
import {z} from 'zod';
import {v2 as cloud} from 'cloudinary';
import {audit,send,noStore} from './http.js';
import {config,payuConfigured} from './config.js';
import {settings,emailOutbox,coordinatorPayouts,transaction} from './models.js';

import {cloudStorageConfigured} from './storage.js';
import {rateLimit} from 'express-rate-limit';
import {limitOptions,perAccount} from './request-limits.js';

const features=['site','internships','exams','labs','portfolio','coordinators','contact','verification','payments'] as const;
let cached:{until:number;value:Promise<string[]>}|undefined;
export function resetMaintenance(){cached=undefined;}
function currentRestrictions(){
  if(!cached||cached.until<Date.now())cached={until:Date.now()+3000,value:paused().catch(error=>{cached=undefined;throw error;})};
  return cached.value;
}
export async function paused(){
  const row=await settings.findOne({key:'main'}).select('maintenance virtualLabsMaintenance').lean();
  return [...(row?.maintenance??[]),...(row?.virtualLabsMaintenance?['labs']:[])] as string[];
}
export const maintenanceGate:RequestHandler=async(req,res,next)=>{
  const path=req.path.toLowerCase().replace(/\/+$/,'');
  if(/^\/(admin|settings|email-preferences|notifications|employee|operations)(\/|$)/.test(path)||
    /^\/auth\/(?!signup|register)/.test(path)||/^\/payments\/.*(verify|reconcile|status|return|webhook)/.test(path))return next();
  // Let an open lab save its last draft even while new work is paused.
  if(req.method==='PATCH'&&/^\/student\/virtual-labs\/[a-f0-9]{24}\/draft$/.test(path))return next();
  const off=await currentRestrictions();
  const service=path.replace(/^\/student\//,'/').split('/')[1];
  const feature:Record<string,string>={internships:'internships',applications:'internships',enrollments:'internships',
    examinations:'exams','virtual-labs':'labs','lab-tools':'labs','lab-preview':'labs',
    portfolios:'portfolio',portfolio:'portfolio',coordinator:'coordinators','coordinator-application':'coordinators',
    contact:'contact',support:'contact',certificates:'verification',payments:'payments'};
  const product=path.startsWith('/payments/')?(path.includes('/exam/')?'exams':path.includes('/virtual-lab/')?'labs':path.includes('/portfolio/')?'portfolio':'internships'):'';
  if(off.includes('site')||(service!=='virtual-labs'&&off.includes(feature[service]))||off.includes(product)){
    noStore(res);res.set('Retry-After','60');
    res.status(503).json({error:{message:'This service is under maintenance. Please try again shortly.',maintenance:true}});return;
  }
  next();
};
export const operations=Router();
operations.get('/maintenance',async(_req,res)=>send(res,await paused()));
operations.patch('/maintenance',async(req,res)=>{
  const {feature,enabled}=z.object({feature:z.enum(features),enabled:z.boolean()}).strict().parse(req.body);
  await transaction(async()=>{
    const update=feature==='labs'?{$set:{virtualLabsMaintenance:enabled}}:enabled?{$addToSet:{maintenance:feature}}:{$pull:{maintenance:feature}};
    await settings.updateOne({key:'main'},update,{upsert:true});
    await audit(req.account._id,'maintenance.update',feature,{enabled});
  });
  resetMaintenance();
  send(res,await paused());
});
async function database(name:string,connect:()=>Promise<mongoose.Connection>){
  const start=Date.now();
  try{
    const db=(await connect()).db!;
    await db.command({ping:1});
    const latency=Date.now()-start;
    const stats=await db.stats().catch(()=>null);
    return {name,status:'Online',info:latency+' ms'+(stats?' · '+stats.collections+' collections · '+(stats.storageSize/1048576).toFixed(2)+' MB allocated':'')};
  }catch{return {name,status:'Unavailable',info:'Connection failed'};}
}
const service=(name:string,active:unknown,info='')=>({name,status:active?'Configured':'Not configured',info});
async function labsHealth(){
  const name='Virtual Labs database';
  if(!config.MONGODB_URI2)return service(name,false);
  const existing=mongoose.connections.find(c=>c.name==='dinterns_virtual_labs'&&c.readyState===1);
  if(existing)return database(name,async()=>existing);
  const probe=mongoose.createConnection(config.MONGODB_URI2,{dbName:'dinterns_virtual_labs',maxPoolSize:1,serverSelectionTimeoutMS:3500});
  try{return await database(name,()=>probe.asPromise());}
  finally{await probe.destroy().catch(()=>{});}
}
async function media(){
  if(!cloudStorageConfigured)return service('Cloudinary',false);
  try{
    const usage=await cloud.api.usage({timeout:5000});
    return {name:'Cloudinary',status:'Online',info:(usage.storage.usage/1048576).toFixed(1)+' MB stored · '+usage.resources+' assets'};
  }catch{return {name:'Cloudinary',status:'Usage unavailable',info:'Check usage permissions or retry later'};}
}
operations.get('/health/email-failures',rateLimit({...limitOptions,keyGenerator:perAccount,limit:30}),async(req,res)=>{
  const page=z.coerce.number().int().min(1).max(100000).default(1).parse(req.query.page);
  const limit=10;
  // Only project delivery metadata. Keep message bodies, payout references and provider responses private.
  const [result]=await emailOutbox.aggregate([
    {$match:{status:'failed'}},
    {$project:{to:1,subject:1,category:1,provider:1,attempts:1,updatedAt:1,failureStatus:1,retryExpired:1}},
    {$unionWith:{coll:coordinatorPayouts.collection.name,pipeline:[
      {$match:{emailStatus:'failed'}},
      {$project:{to:'$emailTo',subject:{$literal:'Coordinator payout receipt'},category:{$literal:'payments'},
        provider:'$emailProvider',attempts:'$emailAttempts',updatedAt:1,failureStatus:'$emailFailureStatus',retryExpired:'$emailRetryExpired'}},
    ]}},
    {$facet:{items:[{$sort:{updatedAt:-1,_id:-1}},{$skip:(page-1)*limit},{$limit:limit}],count:[{$count:'total'}]}},
  ]);
  send(res,{items:result.items,total:result.count[0]?.total??0,page,limit});
});

operations.get('/health',rateLimit({...limitOptions,keyGenerator:perAccount,windowMs:60000,limit:10}),async(_req,res)=>{
  const [primary,labs,cloudinary,pending,failed,coordPending,coordFailed]=await Promise.all([
    database('Main database',async()=>mongoose.connection),
    labsHealth(),
    media(),emailOutbox.countDocuments({status:'pending'}),emailOutbox.countDocuments({status:'failed'}),
    coordinatorPayouts.countDocuments({emailStatus:'pending'}),coordinatorPayouts.countDocuments({emailStatus:'failed'}),
  ]);
  const minutes=Math.floor(process.uptime()/60);
  send(res,{checked:new Date(),services:[
    {name:'API server',status:'Online',info:Math.floor(minutes/60)+' hr '+minutes%60+' min uptime · '+Math.round(process.memoryUsage().rss/1048576)+' MB RAM'},
    primary,labs,cloudinary,service('PayU',payuConfigured,config.PAYU_ENV),
    service('Resend',config.RESEND_API_KEY),service('Brevo',config.BREVO_API_KEY),
    service('Inbound email',config.RESEND_INBOUND_API_KEY&&config.RESEND_WEBHOOK_SECRET),
    service('Broadcast',config.RESEND_BROADCAST_API_KEY&&config.RESEND_BROADCAST_SEGMENT_ID),
    service('Gemini',config.GEMINI_API_KEY),service('LinkedIn',config.LINKEDIN_CLIENT_ID&&config.LINKEDIN_CLIENT_SECRET),
    {name:'Email queue',status:failed+coordFailed?'Needs attention':'Checked',info:(pending+coordPending)+' pending · '+(failed+coordFailed)+' failed'},
  ]});
});
