import {cleanCertificateHistory} from './certificate-history.js';
import {retentionDays,rules} from './storage-policy.js';
import {cleanSupportMail} from './mail-retention.js';
import {sweepCoordinators} from './coordinators.js';
import mongoose from 'mongoose';
import {finishAttempt} from './exams.js';
import {employeeTasks,announcements,audits,conversations,emailOutbox,examAttempts,labDeletionJobs,messages,notifications,supportMailMessages,supportScreenshots,tickets,transaction} from './models.js';
import {config} from './config.js';
import {labStorage} from './lab-storage.js';
import {runInternshipSweep} from './internship-lifecycle.js';
import {cleanSupportScreenshots} from './support-screenshots.js';
import {checkoutStillAuthorized} from './payments.js';
import {siteUpdates,updateImageJobs} from './models.js';
import {removeUpdateImage} from './storage.js';

const day=86_400_000;
const batchSize=250;
const before=(now:Date,days:number)=>new Date(now.getTime()-days*day);

async function cleanEmailBatch(sent:Date,failed:Date){
  const filter={$or:[{status:'sent',updatedAt:{$lte:sent}},{status:'failed',updatedAt:{$lte:failed}}]};
  const batch=await emailOutbox.find(filter).sort({updatedAt:1}).limit(batchSize).select('_id').lean();
  if(!batch.length)return;
  await transaction(async()=>{
    const rows=await emailOutbox.find({...filter,_id:{$in:batch.map(row=>row._id)}}).select('status').lean();
    for(const status of ['sent','failed']){
      const ids=rows.filter(row=>row.status===status).map(row=>row._id);
      if(!ids.length)continue;
      await supportMailMessages.updateMany({direction:'outgoing',outboxId:{$in:ids}},{$set:{deliveryStatus:status},$unset:{outboxId:1}});
      await emailOutbox.deleteMany({_id:{$in:ids},status,updatedAt:{$lte:status==='sent'?sent:failed}});
    }
  });
}
async function cleanExamBatch(cutoff:Date){
  const abandoned=await examAttempts.find({active:true,deadline:{$lte:cutoff}}).sort({deadline:1}).limit(batchSize).select('userId').lean();
  for(const attempt of abandoned)await finishAttempt(attempt._id,attempt.userId);
  const completed={active:false,submittedAt:{$lte:cutoff},$or:[{questions:{$exists:true}},{answers:{$exists:true}}]};
  const batch=await examAttempts.find(completed).sort({submittedAt:1}).limit(batchSize).select('_id').lean();
  if(batch.length)await examAttempts.updateMany({...completed,_id:{$in:batch.map(row=>row._id)}},
    {$unset:{questions:1,answers:1}},{timestamps:false});
}
async function cleanObsoleteRecoveryCodes(cutoff:Date){
  const codes=mongoose.connection.db?.collection('recovery_codes');
  if(!codes)return;
  const filter={createdAt:{$lte:cutoff}};
  const batch=await codes.find(filter,{projection:{_id:1}}).limit(batchSize).toArray();
  if(batch.length)await codes.deleteMany({...filter,_id:{$in:batch.map(row=>row._id)}});
}
async function cleanDeletedLabAccounts(){
  if(!config.MONGODB_URI2)return;
  const jobs=await labDeletionJobs.find().limit(batchSize).select('_id').lean();
  if(!jobs.length)return;
  const ids=jobs.map(job=>job._id);
  const {students}=await labStorage();
  await students.deleteMany({_id:{$in:ids}});
  await labDeletionJobs.deleteMany({_id:{$in:ids}});
}
export async function cleanClosedTickets(now:Date,days=rules.tickets.days){
  const cutoff=before(now,days);
  // Existing tickets don't have closedAt. Their last update is a conservative fallback.
  const due={status:'Closed',$or:[{closedAt:{$lte:cutoff}},{closedAt:null,updatedAt:{$lte:cutoff}}]};
  const batch=await tickets.find(due).select('_id').sort({closedAt:1,updatedAt:1}).limit(batchSize).lean();
  if(!batch.length)return;
  await transaction(async()=>{
    const filter={...due,_id:{$in:batch.map(row=>row._id)}};
    const rows=await tickets.find(filter).select('ticketId').lean();
    if(!rows.length)return;
    const ids=rows.map(row=>row._id);
    const linked={ticketId:{$in:ids}};
    const chats=await conversations.distinct('_id',linked);
    const hrefs=ids.map(id=>'/student/support?record='+id);
    await tickets.deleteMany(filter);
    await messages.deleteMany({conversationId:{$in:chats}});
    await conversations.deleteMany(linked);
    await notifications.deleteMany({href:{$in:hrefs}});
    await emailOutbox.deleteMany({category:{$in:['support','contact']},
      subject:{$in:rows.map(row=>'Reply to DInterns ticket '+row.ticketId)}});
    await audits.deleteMany({targetId:{$in:[...ids,...chats].map(String)}});
    // Keep the deletion job until Cloudinary confirms removal, including on retries.
    await supportScreenshots.updateMany(linked,{$set:{deleteAfter:now,deleting:true}});
  });
}
async function cleanSupport(now:Date,days:number){
  try{await cleanClosedTickets(now,days);}
  finally{await cleanSupportScreenshots(now);}
}
export async function cleanExpiredUpdates(now:Date,days=rules.updates.days){
  const due={expiresAt:{$lte:before(now,days)}};
  // Recheck expiry on transaction retries so an extended announcement keeps its image.
  await transaction(async()=>{
    const rows=await siteUpdates.find(due).sort({expiresAt:1}).select('imageId').limit(batchSize).lean();
    if(!rows.length)return;
    const ids=rows.map(row=>row._id);
    const jobs=rows.filter(row=>row.imageId).map(row=>({imageId:row.imageId}));
    if(jobs.length)await updateImageJobs.insertMany(jobs);
    await siteUpdates.deleteMany({...due,_id:{$in:ids}});
    await audits.deleteMany({action:/^updates\./,targetId:{$in:ids.map(String)}});
  });
  // Only the Cloudinary identifier is needed if storage is temporarily unavailable.
  const pending=await updateImageJobs.find().sort({updatedAt:1}).limit(batchSize).lean();
  for(const job of pending){
    try{await removeUpdateImage(job.imageId);}
    catch{
      await updateImageJobs.updateOne({_id:job._id},{$set:{updatedAt:new Date()}});
      console.warn('Announcement image removal deferred until next sweep');
      continue;
    }
    await updateImageJobs.deleteOne({_id:job._id});
  }
}
async function cleanLabBackups(cutoff:Date){
  if(!config.MONGODB_URI2)return;
  const {students}=await labStorage();
  const due={'active.previousWorkspace':{$exists:true},$or:[
    {'active.previousWorkspace.savedAt':{$lte:cutoff}},
    {'active.previousWorkspace.savedAt':null,updatedAt:{$lte:cutoff}},
  ]};
  const rows=await students.find(due).select('_id').limit(batchSize).lean();
  if(rows.length)await students.updateMany({...due,_id:{$in:rows.map(r=>r._id)}},
    {$unset:{'active.previousWorkspace':1}},{timestamps:false});
}
export async function runRetentionSweep(now=new Date()){
  const days=await retentionDays();
  const results=await Promise.allSettled([
    cleanEmailBatch(before(now,days.sent),before(now,days.failed)),cleanExamBatch(before(now,days.exams)),cleanObsoleteRecoveryCodes(before(now,30)),
    // Apply the shorter read retention alongside the existing MongoDB TTL index.
    notifications.deleteMany({readAt:{$lte:before(now,days.read)}}),
    notifications.deleteMany({readAt:null,createdAt:{$lte:before(now,days.unread)}}),
    cleanCertificateHistory(now),cleanDeletedLabAccounts(),cleanSupportMail(now),cleanSupport(now,days.tickets),cleanExpiredUpdates(now,days.updates),
    days.tasks&&employeeTasks.deleteMany({status:'Completed',completedAt:{$lte:before(now,days.tasks)}}),
    days.announcements&&announcements.deleteMany({createdAt:{$lte:before(now,days.announcements)}}),
    days.routine&&audits.deleteMany({action:{$in:['notification.send','announcement.send','support_mail.reply']},
      createdAt:{$lte:before(now,days.routine)}}),
    days.backup&&cleanLabBackups(before(now,days.backup)),
  ]);
  const errors=results.flatMap(result=>result.status==='rejected'?[result.reason]:[]);
  if(errors.length)throw new AggregateError(errors,'Data retention sweep failed');
}
export function startRetentionWorker(){
  let running=false;
  async function run(){
    if(running)return;
    running=true;
    try{await runRetentionSweep();}
    catch{console.error('DInterns data retention sweep failed');}
    finally{running=false;}
  }
  const timer=setInterval(()=>void run(),60*60*1000);
  timer.unref();
  void run();
  return ()=>clearInterval(timer);
}

export function startInternshipWorker(){
  let running=false;
  async function run(){
    if(running)return;
    running=true;
    try{await sweepCoordinators();}
    catch{console.error('Coordinator lifecycle sweep failed');}
    try{await runInternshipSweep(new Date(),checkoutStillAuthorized);}
    catch{console.error('DInterns internship lifecycle sweep failed');}
    finally{running=false;}
  }
  const timer=setInterval(()=>void run(),5*60*1000);
  timer.unref();
  void run();
  return ()=>clearInterval(timer);
}
