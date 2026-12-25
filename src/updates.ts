import {Router} from 'express';
import multer from 'multer';
import {z} from 'zod';
import {audit,ensure,key,noStore,send} from './http.js';
import {siteUpdates,updateImageJobs} from './models.js';
import {removeUpdateImage,storeAsset} from './storage.js';

export const publicUpdates=Router(),manageUpdates=Router();
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1,fields:16,fieldSize:12000}}).single('image');
const flag=z.enum(['true','false']).transform(v=>v==='true');
const version=z.coerce.number().int().positive();
const form=z.object({
  kind:z.enum(['update','promotion']),title:z.string().trim().min(1).max(100),
  body:z.string().trim().max(2000).default(''),alt:z.string().trim().max(160).default(''),
  link:z.string().trim().max(500).default('').refine(value=>{
    if(!value)return true;
    if(/[\s\\]/.test(value)||! /^(\/(?!\/)|https:\/\/[^/])/i.test(value))return false;
    try{const u=new URL(value,'https://dinterns.online');return !u.username&&!u.password;}catch{return false;}
  },'Use an HTTPS link or a site path starting with /'),
  linkLabel:z.string().trim().max(48).default(''),
  startsAt:z.string().datetime().transform(v=>new Date(v)),expiresAt:z.string().datetime().transform(v=>new Date(v)),
  published:flag,frequency:z.enum(['once','session','manual']),removeImage:flag.optional(),revision:version.optional()
}).strict();
publicUpdates.get('/',async(_req,res)=>{
  noStore(res);
  const now=new Date();
  const items=await siteUpdates.find({published:true,startsAt:{$lte:now},expiresAt:{$gt:now}},'-imageId -__v').sort({startsAt:-1,_id:-1}).lean();
  send(res,{now,items});
});
manageUpdates.get('/',async(_req,res)=>{
  noStore(res);
  send(res,await siteUpdates.find({},'-imageId -__v').sort({updatedAt:-1}).lean());
});
const conflict='This announcement changed. Refresh and try again.';
async function discard(id?:string){
  if(id)await removeUpdateImage(id).catch(()=>updateImageJobs.create({imageId:id}));
}
for(const method of ['post','patch'] as const){
  manageUpdates[method](method==='post'?'/':'/:id',upload,async(req,res)=>{
    const {revision,removeImage,...data}=form.parse(req.body);
    ensure(data.expiresAt>data.startsAt,400,'Expiry must be after the start time.');
    ensure(!data.published||data.expiresAt.getTime()>Date.now(),400,'Choose a future expiry before publishing.');
    ensure(Boolean(data.link)===Boolean(data.linkLabel),400,'Provide both the link and button label.');
    const old=method==='patch'?await siteUpdates.findById(key(req)):null;
    ensure(method==='post'||(old&&old.revision===revision),409,conflict);
    const keep=old&&!removeImage&&!req.file;
    ensure(data.body||req.file||(keep&&old.imageId),400,'Add a message or an image.');
    if(req.file||(keep&&old.imageId))ensure(data.alt,400,'Describe the image for screen readers.');
    const image=req.file?await storeAsset(req.file,false,'updates'):undefined;
    const fields={...data,imageUrl:image?.url||(keep?old.imageUrl:''),imageId:image?.id||(keep?old.imageId:''),revision:(old?.revision??0)+1};
    let saved;
    try{
      saved=old?await siteUpdates.findOneAndUpdate({_id:old._id,revision},{$set:fields},{new:true}):await siteUpdates.create(fields);
      ensure(saved,409,conflict);
    }catch(e){await discard(image?.id);throw e;}
    if(!keep)await discard(old?.imageId);
    await audit(req.account._id,'updates.'+method,saved._id,{published:data.published});
    send(res,{id:saved._id},old?200:201);
  });
}
manageUpdates.delete('/:id',async(req,res)=>{
  const item=await siteUpdates.findOneAndDelete({_id:key(req),revision:version.parse(req.query.revision)});
  ensure(item,409,conflict);
  await discard(item.imageId);
  await audit(req.account._id,'updates.delete',item._id);
  send(res,{deleted:true});
});
