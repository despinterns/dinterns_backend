import mongoose from 'mongoose';
import {Router} from 'express';
import {rateLimit} from 'express-rate-limit';
import {z} from 'zod';
import {config} from './config.js';
import {audit,ensure,noStore,send} from './http.js';
import {settings,transaction} from './models.js';
import {limitOptions,perAccount} from './request-limits.js';
import {fixed,keys,retentionDays,rules,validDays,type RuleKey} from './storage-policy.js';

export const storageAdmin=Router();
storageAdmin.use(rateLimit({...limitOptions,keyGenerator:perAccount,limit:30}),(_req,res,next)=>{noStore(res);next();});
async function policies(){
  const days=await retentionDays();
  return keys.map(key=>({...rules[key],key,days:days[key]}));
}
storageAdmin.get('/rules',async(_req,res)=>send(res,await policies()));
storageAdmin.patch('/rules',async(req,res)=>{
  const input=z.object({key:z.enum(keys as [RuleKey,...RuleKey[]]),days:z.number().int(),previous:z.number().int()}).strict().parse(req.body);
  const {key,days,previous}=input;
  ensure(validDays(key,days),400,'Choose a supported retention period.');
  await transaction(async()=>{
    ensure((await retentionDays())[key]===previous,409,'This rule changed. Refresh before saving.');
    const field=key==='mail'?'supportMailDays':'storageDays.'+key;
    await settings.updateOne({key:'main'},{$set:{[field]:days}},{upsert:true});
    await audit(req.account._id,'storage.retention',key,{previous,days});
  });
  send(res,await policies());
});

type Db=NonNullable<mongoose.Connection['db']>;
async function inspect(db:Db){
  const collections=(await db.listCollections({type:'collection'},{nameOnly:false}).toArray())
    .map(row=>row.name).filter(name=>!name.startsWith('system.'));
  const results=[];
  // Limit concurrent commands so the dashboard does not exhaust the API pool.
  for(let i=0;i<collections.length;i+=5){
    results.push(...await Promise.all(collections.slice(i,i+5).map(async name=>{
      const info={name,note:fixed[name]??null};
      try{
        const stats=await db.command({collStats:name,scale:1,maxTimeMS:4000});
        return {...info,count:stats.count,data:stats.size,allocated:stats.storageSize,indexes:stats.totalIndexSize};
      }catch{return {...info,count:null,data:null,allocated:null,indexes:null};}
    })));
  }
  return {status:'online',rows:results,checkedAt:new Date()};
}
storageAdmin.get('/:database',async(req,res)=>{
  const labs=z.enum(['main','labs']).parse(req.params.database)==='labs';
  if(labs&&!config.MONGODB_URI2)return send(res,{status:'unconfigured',rows:[]});
  let probe:mongoose.Connection|undefined;
  try{
    let connection=mongoose.connection;
    if(labs){
      const existing=mongoose.connections.find(c=>c.name==='dinterns_virtual_labs'&&c.readyState===1);
      if(existing)connection=existing;
      else{
        probe=mongoose.createConnection(config.MONGODB_URI2,{dbName:'dinterns_virtual_labs',maxPoolSize:5,serverSelectionTimeoutMS:4000});
        connection=await probe.asPromise();
      }
    }
    send(res,await inspect(connection.db!));
  }catch{send(res,{status:'unavailable',rows:[]});}
  finally{if(probe)await probe.destroy().catch(()=>{});}
});
