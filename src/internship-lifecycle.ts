import {createHash} from 'node:crypto';
import {shiftCalendarMonth} from './certificate-edits.js';
import {queueMail} from './email.js';
import {audit,ensure,notify} from './http.js';
import {
  audits,certificates,certificateDatePayments,certificateVersions,conversations,emailOutbox,enrollments,
  evaluations,messages,notifications,offerLetters,paymentEvents,payments,promoRedemptions,promos,
  referralRewards,retiredInternshipIds,reviews,submissions,tickets,transaction,
} from './models.js';

export const stages={
  pending:'Under Review', rejected:'Rejected', rules:'Rules Acceptance Pending', active:'Internship In Progress',
  reviewing:'Submission Under Review', revision:'Revision Required', denied:'Submission Rejected', expired:'Expired',
  payment:'Certificate Unlock Pending', review:'Review Pending', available:'Certificate Available', complete:'Completed',
} as const;
export const tracking=(id:unknown)=>'/student/internships/'+id;
export const internshipIdFingerprint=(id:string)=>createHash('sha256').update(id).digest('hex');
export const expiringStages=[stages.rules,stages.active,stages.revision,stages.denied];
const day=86_400_000,indiaOffset=330*60_000;
const statusScope={applicationStatus:'approved',internshipStatus:{$in:expiringStages},
  submissionStatus:{$ne:'approved'},certificateStatus:{$nin:['issued','revoked']}};
const batchSize=250;

export const indiaDay=(instant:Date)=>new Date(Math.floor((instant.getTime()+indiaOffset)/day)*day);
export const internshipDeadline=(now:Date)=>new Date(shiftCalendarMonth(new Date(now.getTime()+indiaOffset),1).getTime()-indiaOffset);
export const openDeadline=(now=new Date())=>({$or:[{deadlineAt:{$exists:false}},{deadlineAt:{$gt:now}}]});
export const expiredInternship=(row:Record<string,any>,now=new Date())=>row.internshipStatus===stages.expired||
  (expiringStages.some(stage=>stage===row.internshipStatus)&&row.deadlineAt&&row.deadlineAt<=now);
const dateTime=(date:Date)=>new Intl.DateTimeFormat('en-IN',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Kolkata'}).format(date)+' IST';

async function initializeDeadline(id:unknown,now:Date){
  await enrollments.updateOne({_id:id,...statusScope,deadlineAt:{$exists:false}},
    {$set:{deadlineAt:internshipDeadline(now)}},{timestamps:false});
}

async function expireInternship(id:unknown,now:Date){
  await transaction(async()=>{
    const filter={_id:id,...statusScope,deadlineAt:{$lte:now}};
    const row=await enrollments.findOne(filter);
    if(!row)return;
    const reapplyUntil=new Date(row.deadlineAt.getTime()+3*day);
    await enrollments.updateOne(filter,{$set:{
      internshipStatus:stages.expired,resumeStage:row.internshipStatus===stages.denied?stages.revision:row.internshipStatus,
      expiredAt:row.deadlineAt,reapplyUntil,
    }});
    const body='Your '+row.domainName+' internship has expired.';
    const resumable=reapplyUntil>now;
    const details=resumable?'Reapply by '+dateTime(reapplyUntil)+' to keep your progress and get another month.':'The three-day reapplication window has closed.';
    await notify(row.userId,'Internship expired',body+' '+details,tracking(row._id));
    await queueMail(row.userId,'internships','Your DInterns internship has expired',{
      lines:[body,details],href:resumable?tracking(row._id):'/student/internships',
      action:resumable?'Open Internship Tracker':'Open Joined Internships',
    });
  });
}

export async function refreshInternship(row:Record<string,any>,now=new Date()){
  if(!expiringStages.some(stage=>stage===row.internshipStatus)||row.applicationStatus!=='approved'||row.submissionStatus==='approved')return row;
  if(!row.deadlineAt)await initializeDeadline(row._id,now);
  else if(row.deadlineAt<=now)await expireInternship(row._id,now);
  else return row;
  return await enrollments.findById(row._id).lean();
}

async function remind(id:unknown,now:Date){
  await transaction(async()=>{
    const row=await enrollments.findOne({_id:id,...statusScope,deadlineAt:{$gt:now}});
    if(!row)return;
    const days=(indiaDay(row.deadlineAt).getTime()-indiaDay(now).getTime())/day;
    if(days<0||![0,1,2,7].includes(days))return;
    const notice=String(days);
    const claimed=await enrollments.updateOne({_id:id,deadlineAt:row.deadlineAt,deadlineNotices:{$ne:notice}},
      {$addToSet:{deadlineNotices:notice}},{timestamps:false});
    if(!claimed.modifiedCount)return;
    const when=days===0?'today':days===1?'tomorrow':'in '+days+' days';
    await queueMail(row.userId,'internships','Your internship deadline is '+when,{
      lines:['Your '+row.domainName+' internship deadline is '+dateTime(row.deadlineAt)+'.',
        'Submit your projects for free before the deadline to send them for admin review.'],
      href:tracking(row._id),action:'Open Internship Tracker',
    });
  });
}

async function purgeExpiredEnrollment(id:unknown,now:Date){
  await transaction(async()=>{
    const filter={_id:id,internshipStatus:stages.expired,reapplyUntil:{$lte:now}};
    const row=await enrollments.findOneAndDelete(filter);
    if(row)await purgeEnrollmentRecords(row);
  });
}

export async function deleteSubmittedInternship(submissionId:string,confirmation:string,actorId:unknown){
  await transaction(async()=>{
    const submission=await submissions.findById(submissionId).select('enrollmentId').lean();
    ensure(submission,404,'Submission not found');
    const row=await enrollments.findOneAndDelete({_id:submission.enrollmentId,studentInternshipId:confirmation});
    ensure(row,400,'Enter the internship ID shown in the submission to confirm deletion');
    await purgeAdminEnrollment(row,actorId,'submission.delete');
  });
}

export async function deleteRejectedApplication(id:string,confirmation:string,actorId:unknown){
  await transaction(async()=>{
    const row=await enrollments.findById(id);
    ensure(row,404,'Internship application not found');
    ensure(row.applicationStatus==='rejected',409,'Only rejected internship applications can be deleted here');
    ensure(row.studentInternshipId===confirmation,400,'Enter the internship ID shown in the application to confirm deletion');
    await enrollments.deleteOne({_id:row._id});
    await purgeAdminEnrollment(row,actorId,'application.delete');
  });
}

async function purgeAdminEnrollment(row:Record<string,any>,actorId:unknown,action:string){
  const openPayment={enrollmentId:row._id,amountInPaise:{$gt:0},testMode:{$ne:true},status:{$in:['created','pending']}};
  ensure(!await payments.exists(openPayment)&&!await certificateDatePayments.exists(openPayment),
    409,'Resolve the pending live payment before deleting this internship');
  // Reserve a fingerprint so a deleted internship ID cannot be issued to a different student.
  await retiredInternshipIds.create({_id:internshipIdFingerprint(row.studentInternshipId)});
  await purgeEnrollmentRecords(row,true);
  await audit(actorId,action,'deleted-internship');
}

async function purgeEnrollmentRecords(row:Record<string,any>,removeTestPayments=false){
    const scope={enrollmentId:row._id};
    const submissionIds=await submissions.distinct('_id',scope);
    const ticketIds=await tickets.distinct('_id',scope);
    const conversationScope={$or:[scope,{ticketId:{$in:ticketIds}}]};
    const conversationIds=await conversations.distinct('_id',conversationScope);
    const certificateIds=await certificates.distinct('_id',scope);
    // Real receipts remain available for refunds and payout reconciliation.
    const removablePayment={...scope,$nor:[{
      amountInPaise:{$gt:0},status:{$in:['paid','refunded','needs_review']},
      ...(removeTestPayments?{testMode:{$ne:true}}:{}),
    }]};
    const paymentIds=[...await payments.distinct('_id',removablePayment),...await certificateDatePayments.distinct('_id',removablePayment)];
    const redemptions=await promoRedemptions.find({paymentId:{$in:paymentIds}}).select('promoId').lean();
    for(const redemption of redemptions)await promos.updateOne({_id:redemption.promoId,used:{$gt:0}},{$inc:{used:-1}});
    await promoRedemptions.deleteMany({paymentId:{$in:paymentIds}});
    await referralRewards.deleteMany({paymentId:{$in:paymentIds}});
    await paymentEvents.deleteMany({paymentId:{$in:paymentIds}});
    await payments.deleteMany(removablePayment);
    await certificateDatePayments.deleteMany(removablePayment);
    await evaluations.deleteMany({submissionId:{$in:submissionIds}});
    await submissions.deleteMany(scope);
    await offerLetters.deleteMany(scope);
    await certificates.deleteMany(scope);
    await certificateVersions.deleteMany(scope);
    await reviews.deleteMany(scope);
    await messages.deleteMany({conversationId:{$in:conversationIds}});
    await conversations.deleteMany(conversationScope);
    await tickets.deleteMany(scope);
    const relatedLinks=[tracking(row._id),'/admin/applications?record='+row._id,
      ...ticketIds.map(ticketId=>'/student/support?record='+ticketId)];
    const noteScope={href:{$in:[...relatedLinks,...submissionIds.map(submissionId=>'/admin/submissions?record='+submissionId)]}};
    const noteIds=await notifications.distinct('_id',noteScope);
    await notifications.deleteMany(noteScope);
    await emailOutbox.deleteMany({'mail.href':{$in:relatedLinks}});
    const targets=[row._id,...submissionIds,...paymentIds,...certificateIds,...ticketIds,...conversationIds,...noteIds].map(String);
    await audits.deleteMany({targetId:{$in:targets}});
}

export async function runInternshipSweep(now:Date,stillAuthorized:(payment:Record<string,any>)=>Promise<boolean>){
  const legacy=await enrollments.find({...statusScope,deadlineAt:{$exists:false}}).select('_id').limit(batchSize).lean();
  for(const row of legacy)await initializeDeadline(row._id,now);
  const due=await enrollments.find({...statusScope,deadlineAt:{$lte:now}}).sort({deadlineAt:1}).select('_id').limit(batchSize).lean();
  for(const row of due)await expireInternship(row._id,now);
  const today=indiaDay(now).getTime()-indiaOffset;
  const upcoming=await enrollments.find({...statusScope,deadlineAt:{$gt:now},
    $or:[0,1,2,7].map(days=>({deadlineAt:{$gte:new Date(today+days*day),$lt:new Date(today+(days+1)*day)},deadlineNotices:{$ne:String(days)}})),
  }).sort({deadlineAt:1}).limit(batchSize).select('_id').lean();
  for(const row of upcoming)await remind(row._id,now);
  // One follow-up per stage. Skip old accounts and recheck eligibility before queueing.
  for(const [stage,notice,subject,body] of [
    [stages.payment,'unlock','Your internship projects have been approved','You can now unlock your certificate from your internship tracker.'],
    [stages.review,'feedback','Share your internship feedback','Complete your remaining reviews to access your letter of recommendation.'],
  ] as const){
    const filter={applicationStatus:'approved',internshipStatus:stage,submissionStatus:'approved',deadlineNotices:{$ne:notice},
      certificatePaymentStatus:stage===stages.payment?{$ne:'paid'}:'paid',certificateStatus:{$ne:'revoked'},
      updatedAt:{$lte:new Date(now.getTime()-2*day),$gt:new Date(now.getTime()-3*day)}};
    const pending=await enrollments.find(filter).select('_id').limit(batchSize).lean();
    for(const item of pending)await transaction(async()=>{
      const row=await enrollments.findOneAndUpdate({...filter,_id:item._id},{$addToSet:{deadlineNotices:notice}},{timestamps:false});
      if(row)await queueMail(row.userId,'internships',subject,{lines:[row.domainName+' internship',body],href:tracking(item._id),action:'Open internship tracker'});
    });
  }
  const expired=await enrollments.find({internshipStatus:stages.expired,reapplyUntil:{$lte:now}}).sort({reapplyUntil:1}).select('_id').limit(batchSize).lean();
  for(const row of expired){
    const unsettled=await payments.findOne({enrollmentId:row._id,gatewayOrderId:{$exists:true},amountInPaise:{$gt:0},status:{$in:['created','pending','failed']}}).lean();
    if(unsettled){
      try{if(await stillAuthorized(unsettled))continue;}
      catch{continue;}
    }
    await purgeExpiredEnrollment(row._id,now);
  }
}
