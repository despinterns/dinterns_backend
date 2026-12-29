import {mailRoutingSettings} from './models.js';
import type {Request,Response} from 'express';
import {z} from 'zod';
import {email,ensure,key,send} from './http.js';
import {removeAccountPortfolio} from './portfolio-assets.js';
import {
  linkedinStates,employeeTasks,employeePayoutHistory,companyPayoutSettings,adminSectionReads,
  users,sessions,emailOtps,emailOutbox,policies,enrollments,submissions,evaluations,offerLetters,
  certificates,certificateVersions,payments,certificateDatePayments,examAttempts,examPayments,examCertificates,paymentEvents,labPayments,labCertificates,labDeletionJobs,portfolioPayments,
  reviews,siteReviews,tickets,supportScreenshots,conversations,messages,notifications,supportMailThreads,supportMailMessages,
  coordinatorApplications,coordinatorPayouts,referrals,referralRewards,audits,promos,promoRedemptions,transaction,
} from './models.js';

// Called inside the same transaction as the account lookup. Never match by phone or email alone.
export async function eraseEmployee(id:string,actorId?:unknown,legacy=false){
  const account=await users.findOneAndDelete({_id:id,role:'employee',
    ...(legacy?{accountStatus:'suspended',employeeRemovedAt:{$type:'date'}}:{})});
  if(legacy&&!account)return;
  ensure(account,404,'Employee not found');
  const tasks=await employeeTasks.distinct('_id',{employeeId:id});
  await employeeTasks.deleteMany({employeeId:id});
  await mailRoutingSettings.updateOne({_id:'main','mailboxes.accounts':id},
    {$pull:{'mailboxes.$[].accounts':id},$inc:{revision:1}});
  await employeePayoutHistory.deleteOne({_id:id});
  await adminSectionReads.deleteMany({adminId:id});
  await sessions.deleteMany({userId:id});
  await notifications.deleteMany({userId:id});
  await policies.deleteMany({userId:id});
  await emailOtps.deleteMany({email:account.email});
  await emailOutbox.deleteMany({to:account.email});
  await promos.updateMany({userIds:id},{$pull:{userIds:id}});
  // Vacate future allocations without changing percentages or rewriting shared financial records.
  await companyPayoutSettings.updateMany({'allocations.userId':id},
    {$unset:{'allocations.$[slot].userId':1},$inc:{revision:1}},{arrayFilters:[{'slot.userId':id}]});
  await audits.deleteMany({$or:[{actorId:id},{targetId:{$in:[id,...tasks.map(String)]}},
    {action:{$in:['employee.task_assign','employee.task_review']},'metadata.employeeId':id}]});
  await audits.create({actorId,action:'employee.delete',targetId:'deleted-account'});
}

export async function cleanRemovedEmployees(){
  const removed=users.find({role:'employee',accountStatus:'suspended',employeeRemovedAt:{$type:'date'}}).select('_id').lean().cursor();
  for await(const row of removed)await transaction(()=>eraseEmployee(String(row._id),undefined,true));
}

export async function deleteUserAccount(req:Request,res:Response){
  const id=key(req);
  const {confirmEmail}=z.object({confirmEmail:email}).strict().parse(req.body);
  await transaction(async()=>{
    const account=await users.findById(id).select('role email mobileNumber');
    ensure(account,404,'Account not found');
    ensure(account.role!=='admin',403,'Administrator accounts cannot be deleted from this screen');
    ensure(account.email===confirmEmail,400,'Enter the email address shown on the account to confirm deletion');
    if(account.role==='employee')return eraseEmployee(id,req.account._id);
    await users.deleteOne({_id:id,role:{$ne:'admin'}});
    await removeAccountPortfolio(id);

    const owner={userId:id};
    const enrollmentIds=await enrollments.distinct('_id',owner);
    const enrollmentScope={$or:[owner,{enrollmentId:{$in:enrollmentIds}}]};
    const submissionIds=await submissions.distinct('_id',enrollmentScope);
    const guestContacts=[{email:account.email},...(account.mobileNumber?[{phone:account.mobileNumber}]:[])];
    const ticketScope={$or:[...enrollmentScope.$or,{userId:null,$or:guestContacts}]};
    const ticketIds=await tickets.distinct('_id',ticketScope);
    const conversationScope={$or:[...enrollmentScope.$or,{ticketId:{$in:ticketIds}}]};
    const conversationIds=await conversations.distinct('_id',conversationScope);
    const paymentIds=[
      ...await payments.distinct('_id',enrollmentScope),
      ...await certificateDatePayments.distinct('_id',enrollmentScope),
      ...await examPayments.distinct('_id',owner),
      ...await labPayments.distinct('_id',owner),
      ...await portfolioPayments.distinct('_id',owner),
    ];
    const certificateIds=[
      ...await certificates.distinct('_id',enrollmentScope),
      ...await examCertificates.distinct('_id',owner),
      ...await labCertificates.distinct('_id',owner),
    ];
    const threadScope={contact:account.email};
    const threadIds=await supportMailThreads.distinct('_id',threadScope);
    const mailScope={$or:[{threadId:{$in:threadIds}},{from:account.email},{replyTo:account.email},{to:account.email}]};
    const mailIds=await supportMailMessages.distinct('_id',mailScope);
    const mailOutboxIds=await supportMailMessages.distinct('outboxId',mailScope);
    const reviewIds=[...await reviews.distinct('_id',enrollmentScope),...await siteReviews.distinct('_id',owner)];
    const notificationIds=await notifications.distinct('_id',owner);
    const coordinatorApplicationIds=await coordinatorApplications.distinct('_id',owner);
    const coordinatorScope={$or:[owner,{coordinatorId:id}]};
    const payoutIds=await coordinatorPayouts.distinct('_id',{coordinatorId:id});
    const promoIds=await promoRedemptions.distinct('promoId',owner);

    await sessions.deleteMany(owner);
    await linkedinStates.deleteMany(owner);
    await emailOtps.deleteMany({email:account.email});
    await emailOutbox.deleteMany({$or:[{to:account.email},{_id:{$in:mailOutboxIds}}]});
    await policies.deleteMany(owner);
    await evaluations.deleteMany({submissionId:{$in:submissionIds}});
    await submissions.deleteMany(enrollmentScope);
    await offerLetters.deleteMany({enrollmentId:{$in:enrollmentIds}});
    await certificates.deleteMany(enrollmentScope);
    await certificateVersions.deleteMany(enrollmentScope);
    await examAttempts.deleteMany(owner);
    await examCertificates.deleteMany(owner);
    await paymentEvents.deleteMany({paymentId:{$in:paymentIds}});
    await payments.deleteMany(enrollmentScope);
    await portfolioPayments.deleteMany(owner);
    await certificateDatePayments.deleteMany(enrollmentScope);
    await examPayments.deleteMany(owner);
    await labPayments.deleteMany(owner);
    await labCertificates.deleteMany(owner);
    await labDeletionJobs.updateOne({_id:id},{$setOnInsert:{_id:id}},{upsert:true});
    await reviews.deleteMany(enrollmentScope);
    await siteReviews.deleteMany(owner);
    await messages.deleteMany({$or:[{conversationId:{$in:conversationIds}},{senderId:id}]});
    await conversations.deleteMany(conversationScope);
    await supportScreenshots.updateMany({ticketId:{$in:ticketIds}},{$set:{deleteAfter:new Date(),deleting:true}});
    await tickets.deleteMany(ticketScope);
    await supportMailMessages.deleteMany(mailScope);
    await supportMailThreads.deleteMany(threadScope);
    await notifications.deleteMany(owner);
    await referrals.deleteMany(coordinatorScope);
    await referralRewards.deleteMany(coordinatorScope);
    await coordinatorApplications.deleteMany(owner);
    await coordinatorPayouts.deleteMany({coordinatorId:id});
    await promoRedemptions.deleteMany(owner);
    await promos.deleteMany({bundlePaymentId:{$in:paymentIds}});
    await promos.updateMany({_id:{$in:promoIds},used:{$gt:0}},{$inc:{used:-1}});
    await promos.updateMany({userIds:id},{$pull:{userIds:id}});
    await enrollments.deleteMany(owner);
    const targets=[id,...enrollmentIds,...submissionIds,...ticketIds,...conversationIds,...paymentIds,...certificateIds,
      ...payoutIds,...reviewIds,...notificationIds,...coordinatorApplicationIds,...mailIds,...threadIds].map(String);
    await audits.deleteMany({$or:[{actorId:id},{targetId:{$in:targets}}]});
    await audits.create({actorId:req.account._id,action:'user.delete',targetId:'deleted-account'});
  });
  send(res,{deleted:true});
}
