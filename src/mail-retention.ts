import {createHash} from 'node:crypto';
import {emailOutbox,removedMailIds,settings,supportMailMessages,supportMailThreads,transaction} from './models.js';
import {ensure} from './http.js';

const day=86_400_000;
const digest=(id:string)=>createHash('sha256').update(id).digest('hex');
export const previouslyRemoved=(id:string)=>removedMailIds.exists({digest:digest(id)});
export async function mailDays(){
  return (await settings.findOne({key:'main'}).select('supportMailDays').lean())?.supportMailDays??30;
}

// Run inside the same transaction as the selection. Preserve pending deliveries.
export async function removeThreads(filter:Record<string,unknown>,expected?:number){
  const rows=await supportMailThreads.find({...filter,starred:{$ne:true}}).sort({lastAt:1}).limit(250).select('_id').lean();
  if(expected!==undefined)ensure(rows.length===expected,409,'A conversation changed or is starred. Refresh and select again.');
  if(!rows.length)return 0;
  const ids=rows.map(row=>row._id);
  const scope={threadId:{$in:ids}};
  const messages=await supportMailMessages.find(scope).select('direction providerId outboxId').lean();
  // Keep only fingerprints during the recent-import window, never message content.
  const expiresAt=new Date(Date.now()+35*day);
  const markers=messages.filter(m=>m.direction==='incoming'&&m.providerId).map(m=>({digest:digest(m.providerId),expiresAt}));
  if(markers.length)await removedMailIds.insertMany(markers);
  await emailOutbox.deleteMany({_id:{$in:messages.flatMap(m=>m.outboxId?[m.outboxId]:[])},status:{$in:['sent','failed']}});
  await supportMailMessages.deleteMany(scope);
  await supportMailThreads.deleteMany({_id:{$in:ids}});
  return ids.length;
}
export function cleanSupportMail(now:Date){
  return transaction(async()=>removeThreads({lastAt:{$lte:new Date(now.getTime()-await mailDays()*day)}}));
}
