import {sweepCoordinators} from './coordinators.js';
import mongoose from 'mongoose';
import {finishAttempt} from './exams.js';
import {emailOutbox,examAttempts,labDeletionJobs,notifications,supportMailMessages,transaction} from './models.js';
import {config} from './config.js';
import {labStorage} from './lab-storage.js';
import {runInternshipSweep} from './internship-lifecycle.js';
import {cleanSupportScreenshots} from './support-screenshots.js';
import {checkoutStillAuthorized} from './payments.js';

const day=86_400_000;
const batchSize=250;
const before=(now:Date,days:number)=>new Date(now.getTime()-days*day);

async function cleanEmailBatch(cutoff:Date){
  const filter={status:{$in:['sent','failed']},updatedAt:{$lte:cutoff}};
  const batch=await emailOutbox.find(filter).sort({updatedAt:1}).limit(batchSize).select('_id').lean();
  if(!batch.length)return;
  await transaction(async()=>{
    const rows=await emailOutbox.find({...filter,_id:{$in:batch.map(row=>row._id)}}).select('status').lean();
    for(const status of ['sent','failed']){
      const ids=rows.filter(row=>row.status===status).map(row=>row._id);
      if(!ids.length)continue;
      await supportMailMessages.updateMany({direction:'outgoing',outboxId:{$in:ids}},{$set:{deliveryStatus:status},$unset:{outboxId:1}});
      await emailOutbox.deleteMany({_id:{$in:ids},status,updatedAt:{$lte:cutoff}});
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
export async function runRetentionSweep(now=new Date()){
  const results=await Promise.allSettled([
    cleanEmailBatch(before(now,30)),cleanExamBatch(before(now,90)),cleanObsoleteRecoveryCodes(before(now,30)),
    // Apply the shorter read retention alongside the existing MongoDB TTL index.
    notifications.deleteMany({readAt:{$lte:before(now,15)}}),
    notifications.deleteMany({readAt:null,createdAt:{$lte:before(now,30)}}),
    cleanDeletedLabAccounts(),cleanSupportScreenshots(now),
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
