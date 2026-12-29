import {Router} from 'express';
import {rateLimit} from 'express-rate-limit';
import {z} from 'zod';
import {config} from './config.js';
import {formatAdminMessage} from './admin-mail-format.js';
import {audit,duplicate,email,ensure,noStore,oid,send,string} from './http.js';
import {companyPayoutSettings,mailRoutingSettings,transaction,users} from './models.js';
import {address,getMailProvider,routingState,systemSenders} from './mail-routing.js';
import {sendMail} from './email.js';
import {limitOptions,perAccount} from './request-limits.js';

const localName=z.string().trim().toLowerCase().max(64).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/,'Enter the name before @ using letters, numbers, dots, hyphens or underscores');
const staff={role:{$in:['admin','employee']},accountStatus:'active'};
const revision=z.number().int().nonnegative();
const access=z.object({revision,local:localName,accounts:z.array(oid).max(500).transform(ids=>[...new Set(ids)])}).strict();
const removal=z.object({revision,local:localName}).strict();
const manager=async(id:unknown)=>ensure(await companyPayoutSettings.exists({_id:'main',managerId:id}),403,'Only the payout manager can manage company addresses.');
export const webmail=Router();
webmail.use(async(req,res,next)=>{noStore(res);await manager(req.account._id);next();});
webmail.get('/',async(_req,res)=>{
  const state=await routingState();
  const accounts=await users.find(staff).select('fullName email role').sort({fullName:1}).lean();
  send(res,{domain:config.MAIL_DOMAIN,revision:state.revision,accounts,mailboxes:state.mailboxes.map(box=>({
    ...box,system:systemSenders.includes(box.local),inUse:Object.values(state.senders).includes(box.local),
  }))});
});
webmail.route('/').post(change).patch(change).delete(change);
async function change(req:import('express').Request,res:import('express').Response){
  const input=req.method==='DELETE'?{...removal.parse(req.body),accounts:undefined}:access.parse(req.body);
  const {local,revision}=input;
  try{
    await transaction(async()=>{
      await manager(req.account._id);
      const state=await routingState();
      ensure(state.revision===revision,409,'Mail settings changed. Reload and try again.');
      const existing=state.mailboxes.find(box=>box.local===local);
      if(req.method==='POST')ensure(!existing,409,'That address already exists.');
      else ensure(existing,404,'Address not found.');
      // Array order records creation order. Updating access must keep the original position.
      const mailboxes=state.mailboxes.slice();
      if(input.accounts){
        ensure(await users.countDocuments({...staff,_id:{$in:input.accounts}})===input.accounts.length,400,'Choose active employees or admins only.');
        if(existing)existing.accounts=input.accounts;
        else mailboxes.push({local,accounts:input.accounts});
      }else{
        mailboxes.splice(mailboxes.findIndex(box=>box.local===local),1);
        ensure(!systemSenders.includes(local),409,'System addresses cannot be deleted.');
        ensure(!Object.values(state.senders).includes(local),409,'Change this sender in Mail Management before deleting it.');
      }
      const saved=await mailRoutingSettings.updateOne({_id:'main',revision},{$set:{mailboxes},$inc:{revision:1}},{upsert:revision===0});
      ensure(saved.matchedCount||saved.upsertedCount,409,'Mail settings changed. Reload and try again.');
      await audit(req.account._id,'webmail.'+req.method.toLowerCase(),local,{accounts:input.accounts??[]});
    });
  }catch(error){
    if(duplicate(error))ensure(false,409,'Mail settings changed. Reload and try again.');
    throw error;
  }
  send(res,{saved:true});
}

export const customMail=Router();
customMail.use((_req,res,next)=>{noStore(res);next();});
customMail.get('/',async(req,res)=>{
  const state=await routingState();
  send(res,{addresses:state.mailboxes.filter(box=>box.accounts.includes(String(req.account._id))).map(box=>address(box.local)),
    configured:Boolean(getMailProvider(state.routes.custom)?.key)});
});
const draft=z.object({from:email,to:email,subject:string(1,150).regex(/^[^\r\n]+$/),message:string(1,5000),requestId:z.uuid()}).strict();
customMail.post('/',rateLimit({...limitOptions,limit:10,keyGenerator:perAccount}),async(req,res)=>{
  const input=draft.parse(req.body);
  const state=await routingState();
  const box=state.mailboxes.find(box=>address(box.local)===input.from&&box.accounts.includes(String(req.account._id)));
  ensure(box,403,'You do not have access to this sender. Refresh your address list.');
  ensure(getMailProvider(state.routes.custom)?.key,503,'Custom Mail is not configured.');
  const {lines,formattedBody}=formatAdminMessage(input.message);
  const result=await sendMail({sender:'info',category:'custom',fromLocal:box.local,formattedBody,to:input.to,subject:input.subject,mail:{lines}},
    'custom-mail/'+req.account._id+'/'+input.requestId,state.routes.custom);
  ensure(result.ok,502,'Delivery could not be confirmed. Check the provider before sending again.');
  send(res,{sent:true});
});
