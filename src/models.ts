import mongoose, {Schema} from 'mongoose';

mongoose.set('transactionAsyncLocalStorage', true);
const Id = Schema.Types.ObjectId;
const Mixed = Schema.Types.Mixed;
export const certificatePerformance=['Good','Excellent'] as const;
export type CertificatePerformance=typeof certificatePerformance[number];
const performanceField={type:String,enum:[...certificatePerformance]};
const promoFields={promoId:Id,promoCode:String,originalAmountInPaise:Number,supersededPayuOrders:Mixed};

function collection(name: string, fields: ConstructorParameters<typeof Schema<Record<string, any>>>[0]) {
  return mongoose.model<Record<string, any>>(name, new Schema(fields, {
    timestamps: true, strict: 'throw', versionKey: false, collection: name,
  }));
}

const studentDetails=new Schema({
  college:String,course:String,courseYear:String,branch:String,github:String,linkedin:String,website:String,
},{_id:false,strict:'throw'});
export const users = collection('users', {
  cardToken:{type:String,select:false,unique:true,sparse:true},
  studentDetails:{type:studentDetails,select:false},
  fullName: String, email: {type:String,unique:true}, mobileNumber: {type:String,unique:true},
  passwordHash: {type:String,select:false}, role: {type:String,default:'student',enum:['student','coordinator','admin','employee']},
  employeePages:{type:[String],default:undefined},employeeUpiId:String,employeeRemovedAt:Date,
  emailVerified: {type:Boolean,default:false}, mobileVerified: {type:Boolean,default:false},
  accountStatus: {type:String,default:'active',enum:['active','suspended']}, sessionVersion: {type:Number,default:0},
  internshipApplicationRevision:Number,officialTelegramClickedAt:Date,
});
export const employeeTasks=collection('employee_tasks',{
  employeeId:Id,title:String,brief:String,priority:String,due:String,status:String,submission:String,feedback:String,
  submittedAt:Date,completedAt:Date,
});
employeeTasks.schema.index({employeeId:1,createdAt:-1});
export const adminFactors=collection('admin_factors',{_id:String,secret:String,recovery:String,last:Number,enabled:Boolean,expiresAt:{type:Date,expires:0}});
export const linkedinStates=collection('linkedin_states',{_id:String,userId:Id,text:String,expiresAt:{type:Date,expires:0}});
export const sessions = collection('sessions', {
  userId: {type:Id,index:true}, version:Number, expiresAt:{type:Date,expires:0},
});
export const emailOtps=collection('email_otps',{
  email:String,purpose:String,digest:String,attempts:Number,sentAt:Date,expiresAt:{type:Date,expires:0},usedAt:Date,binding:String,
});
emailOtps.schema.index({email:1,purpose:1},{unique:true});
export const emailOutbox=collection('email_outbox',{
  sender:String,fromLocal:String,to:String,subject:String,mail:Mixed,status:String,nextAt:Date,attempts:Number,firstAt:Date,provider:String,category:String,failureStatus:Number,retryExpired:Boolean,
});
export const adminMailTemplates=collection('admin_mail_templates',{
  name:String,nameKey:{type:String,unique:true},subject:String,message:String,
});
export const mailRoutingSettings=collection('mail_routing_settings',{_id:String,routes:Mixed,senders:Mixed,mailboxes:Mixed,revision:Number});
export const broadcastRequests=collection('broadcast_requests',{
  _id:String,broadcastId:String,expiresAt:{type:Date,expires:0},
});
emailOutbox.schema.index({status:1,nextAt:1});
emailOutbox.schema.index({status:1,updatedAt:1});
export const removedMailIds=collection('removed_mail_ids',{
  digest:{type:String,unique:true},expiresAt:{type:Date,expires:0},
});
export const supportMailThreads=collection('support_mail_threads',{
  starred:Boolean,
  mailbox:String,contact:String,displayFrom:String,subject:String,preview:String,unread:Boolean,lastAt:Date,lastIncomingId:Id,
});
supportMailThreads.schema.index({lastAt:-1,_id:-1});
export const supportMailMessages=collection('support_mail_messages',{
  threadId:Id,direction:String,from:String,replyTo:String,to:[String],subject:String,body:String,attachments:[Mixed],
  providerId:{type:String,unique:true,sparse:true},messageId:String,references:[String],outboxId:{type:Id,index:true,sparse:true},sentAt:Date,deliveryStatus:String,
});
supportMailMessages.schema.index({messageId:1});
supportMailMessages.schema.index({references:1});
supportMailMessages.schema.index({threadId:1,sentAt:-1,_id:-1});
export const usedChallenges = collection('used_signup_challenges',{challenge:{type:String,unique:true},expiresAt:{type:Date,expires:0}});
export const policies = collection('policy_acceptances',{userId:{type:Id,index:true}, termsVersion:String, privacyVersion:String, acceptedAt:Date});

export const domains = collection('internship_domains', {
  domainName:String, domainCode:{type:String,unique:true}, category:String, description:String, imagePublicId:String, imageUrl:String,
  durationWeeks:Number, durationMonths:Number, totalTasks:Number, minimumRequiredTasks:Number, taskPdfPublicId:{type:String,select:false},
  currentVersion:Id, version:Number, applicationCount:{type:Number,default:0}, status:{type:String,index:true}, createdBy:Id,
});
export const domainVersions = collection('internship_domain_versions',{
  domainId:Id, version:Number, domainName:String, domainCode:String, imageUrl:String, durationWeeks:Number, durationMonths:Number, totalTasks:Number,
  minimumRequiredTasks:Number, taskPdfPublicId:{type:String,select:false},
});
domainVersions.schema.index({domainId:1,version:1},{unique:true});
export const enrollments = collection('internship_enrollments',{
  userId:Id, domainId:Id, domainVersionId:Id, domainName:String, domainCode:String, imageUrl:String, durationWeeks:Number, durationMonths:Number,
  totalTasks:Number, minimumRequiredTasks:Number, taskVersion:Number, studentInternshipId:{type:String,unique:true},
  applicationDetails:Mixed, applicationStatus:{type:String,index:true}, internshipStatus:{type:String,index:true},
  active:Boolean, applicationDate:Date, approvedAt:Date, approvedBy:Id, startDate:Date, endDate:Date,
  decisionReason:String, rulesAcceptedAt:Date, rulesVersion:String, offerLetterIssuedAt:Date, offerLetterAccessedAt:Date,
  taskDocumentAccessedAt:Date, latestSubmissionId:Id, submissionVersion:Number, submissionStatus:{type:String,index:true},
  submissionDraft:Mixed, certificatePaymentStatus:String, reviewSubmitted:Boolean, certificateStatus:String, completedAt:Date,
  deadlineAt:Date,expiredAt:Date,reapplyUntil:Date,resumeStage:String,deadlineNotices:[String],
  linkedinAlternative:String, reviewAssistance:Mixed,
});
enrollments.schema.index({userId:1,createdAt:-1});
enrollments.schema.index({domainId:1,userId:1});
enrollments.schema.index({internshipStatus:1,deadlineAt:1});
enrollments.schema.index({internshipStatus:1,reapplyUntil:1});
enrollments.schema.index({userId:1,domainId:1},{unique:true,partialFilterExpression:{active:true}});
export const retiredInternshipIds=collection('retired_internship_ids',{_id:String});
export const submissions = collection('internship_submissions',{
  enrollmentId:Id,userId:Id,certificateName:String,taskLinks:[String],linkedinPostLink:String,linkedinAlternative:String,
  submissionVersion:Number,status:{type:String,index:true},feedback:String,reviewedBy:Id,reviewedAt:Date,submittedAt:Date,performance:performanceField,paymentReceipt:Mixed,
});
submissions.schema.index({enrollmentId:1,submissionVersion:1},{unique:true});
export const evaluations = collection('submission_evaluations',{submissionId:{type:Id,unique:true},reviewedBy:Id,decision:String,feedback:String,tasks:[String],performance:performanceField});
export const offerLetters = collection('offer_letters',{
  enrollmentId:{type:Id,unique:true},candidateName:String,domainName:String,studentInternshipId:String,startDate:Date,endDate:Date,
  durationWeeks:Number, durationMonths:Number,issueDate:Date,signatory:String,reference:String,
});
const certFields = {
  recommendationIssueDate:Date,
  enrollmentId:Id,userId:Id,certificateId:String,candidateName:String,domainName:String,startDate:Date,endDate:Date,issueDate:Date,
  documentVersion:Number,paymentId:Id,status:String,revokedAt:Date,revocationReason:String,signatory:String,correctionReason:String,performance:performanceField,
};
export const certificates = collection('certificates',{
  ...certFields,enrollmentId:{type:Id,unique:true},certificateId:{type:String,unique:true},userId:{type:Id,index:true},
  studentNameEditedAt:Date,
});
export const certificateVersions = collection('certificate_versions',{...certFields,reissuedBy:Id,replacedAt:Date});
certificateVersions.schema.index({replacedAt:1,status:1});
certificateVersions.schema.index({enrollmentId:1,documentVersion:1},{unique:true});
export const payments = collection('payments',{
  ...promoFields,
  plan:String, labPromoCode:String,
  enrollmentId:{type:Id,unique:true},userId:{type:Id,index:true},studentInternshipId:String,candidateName:String,domainName:String,
  gatewayOrderId:{type:String,unique:true,sparse:true},gatewayPaymentId:{type:String,unique:true,sparse:true},
  payuOrderIds:{type:[String],default:undefined,index:true,sparse:true},
  amountInPaise:Number,currency:String,status:{type:String,index:true},verifiedAt:Date,lease:Date,leaseToken:String,orderAttemptAt:Date,refundedAt:Date,refundAmount:Number, testMode:Boolean,
});
export const certificateDatePayments=collection('certificate_date_payments',{
  enrollmentId:{type:Id,index:true},userId:{type:Id,index:true},certificateRecordId:Id,
  startDate:Date,endDate:Date,previousStartDate:Date,previousEndDate:Date,active:Boolean,testMode:Boolean,
  gatewayOrderId:{type:String,unique:true,sparse:true},gatewayPaymentId:{type:String,unique:true,sparse:true},
  payuOrderIds:{type:[String],default:undefined,index:true,sparse:true},
  amountInPaise:Number,currency:String,status:String,verifiedAt:Date,lease:Date,leaseToken:String,orderAttemptAt:Date,refundedAt:Date,refundAmount:Number,
});
certificateDatePayments.schema.index({enrollmentId:1,active:1},{unique:true,partialFilterExpression:{active:true}});
export const paymentEvents = collection('payment_events',{eventId:{type:String,unique:true},paymentId:Id,type:String});
export const labPayments=collection('lab_payments',{
  ...promoFields,labAttemptId:Id,userId:{type:Id,index:true},candidateName:String,domainName:String,testMode:Boolean,
  bundlePaymentId:{type:Id,index:true,sparse:true},
  gatewayOrderId:{type:String,unique:true,sparse:true},gatewayPaymentId:{type:String,unique:true,sparse:true},
  payuOrderIds:{type:[String],default:undefined,index:true,sparse:true},
  amountInPaise:Number,currency:String,status:String,verifiedAt:Date,lease:Date,leaseToken:String,orderAttemptAt:Date,refundedAt:Date,refundAmount:Number,
});
labPayments.schema.index({labAttemptId:1,userId:1,testMode:1},{unique:true});
export const labCertificates=collection('virtual_lab_certificates',{
  attemptId:{type:Id,unique:true},userId:{type:Id,index:true},paymentId:Id,certificateId:{type:String,unique:true},
  candidateName:String,domainName:String,hours:Number,durationMinutes:Number,issueDate:Date,status:String,testMode:Boolean,
});
export const labDeletionJobs=collection('lab_deletion_jobs',{});
export const supersededPayuPayments=collection('superseded_payu_payments',{
  _id:String,paymentId:Id,gatewayPaymentId:String,amountInPaise:Number,refundAmount:Number,testMode:Boolean,
});
export const examinations=collection('examinations',{
  name:String,durationMinutes:Number,totalQuestions:Number,passingPercentage:Number,questions:{type:[Mixed],select:false},
  status:{type:String,index:true},bannerUrl:String,bannerId:String,revision:Number,createdBy:Id,
});
export const examAttempts=collection('exam_attempts',{
  examId:Id,userId:Id,examName:String,questions:{type:[Mixed],select:false},answers:Mixed,
  totalQuestions:Number,passingPercentage:Number,startedAt:Date,deadline:Date,submittedAt:Date,active:Boolean,
  correctCount:Number,passed:Boolean,
});
examAttempts.schema.index({userId:1,examId:1,createdAt:-1});
examAttempts.schema.index({examId:1,active:1,userId:1});
examAttempts.schema.index({userId:1,examId:1,active:1},{unique:true,partialFilterExpression:{active:true}});
examAttempts.schema.index({active:1,submittedAt:1});
examAttempts.schema.index({active:1,deadline:1});
export const examPayments=collection('exam_payments',{
  ...promoFields,
  examId:Id,attemptId:Id,userId:Id,examName:String,candidateName:String,testMode:Boolean,active:Boolean,
  gatewayOrderId:{type:String,unique:true,sparse:true},gatewayPaymentId:{type:String,unique:true,sparse:true},
  payuOrderIds:{type:[String],default:undefined,index:true,sparse:true},
  amountInPaise:Number,currency:String,status:String,verifiedAt:Date,lease:Date,leaseToken:String,orderAttemptAt:Date,refundedAt:Date,refundAmount:Number,
});
examPayments.schema.index({userId:1,examId:1,testMode:1,active:1},{unique:true,partialFilterExpression:{active:true}});
export const examCertificates=collection('exam_certificates',{
  examId:Id,attemptId:Id,userId:Id,examName:String,candidateName:String,testMode:Boolean,
  certificateId:{type:String,unique:true},paymentId:{type:Id,unique:true},status:String,completedAt:Date,issueDate:Date,requiresSiteReview:Boolean,
});
examCertificates.schema.index({userId:1,examId:1,testMode:1,status:1});
export const reviews = collection('reviews',{
  enrollmentId:{type:Id,unique:true},userId:Id,displayName:String,domainName:String,rating:Number,text:String,experience:String,
  suggestions:String,consent:Boolean,adminManaged:Boolean,anonymousText:String,anonymousId:String,moderation:{type:String,index:true},kind:String,
});
reviews.schema.index({consent:1,moderation:1,createdAt:-1});
reviews.schema.index({userId:1,kind:1});
export const siteReviews=collection('site_reviews',{
  userId:{type:Id,unique:true},displayName:String,rating:Number,text:String,suggestions:String,
  consent:Boolean,adminManaged:Boolean,anonymousText:String,anonymousId:String,moderation:{type:String,index:true},
});
siteReviews.schema.index({consent:1,moderation:1,createdAt:-1});
export const tickets = collection('support_tickets',{
  ticketId:{type:String,unique:true},userId:{type:Id,index:true},studentName:String,email:String,phone:String,enrollmentId:Id,studentInternshipId:String,
  category:String,subject:String,description:String,status:{type:String,index:true},priority:String,reopenBlocked:Boolean,closedAt:Date,autoCloseAt:Date,autoCloseStartedAt:Date,
});
tickets.schema.index({status:1,autoCloseAt:1});
tickets.schema.index({status:1,closedAt:1,updatedAt:1});
export const supportScreenshots=collection('support_screenshots',{
  ticketId:Id,format:String,deleteAfter:Date,deleteLease:Date,deleting:Boolean,
});
supportScreenshots.schema.index({ticketId:1});
supportScreenshots.schema.index({deleteAfter:1});
export const conversations = collection('conversations',{
  userId:{type:Id,index:true},enrollmentId:Id,ticketId:{type:Id,unique:true,sparse:true},subject:String,studentReadAt:Date,adminReadAt:Date,
  lastAuthorRole:String,
});
conversations.schema.index({userId:1,updatedAt:-1});
export const messages = collection('messages',{conversationId:{type:Id,index:true},senderId:Id,senderRole:String,content:String});
messages.schema.index({conversationId:1,_id:-1});
export const notifications = collection('notifications',{userId:Id,title:String,body:String,href:String,readAt:Date,popup:Boolean});
notifications.schema.index({userId:1,createdAt:-1,_id:-1});
notifications.schema.index({userId:1,readAt:1,createdAt:-1});
notifications.schema.index({userId:1,popup:1,readAt:1,createdAt:1,_id:1});
notifications.schema.index({readAt:1,createdAt:1});
notifications.schema.index({readAt:1},{expireAfterSeconds:30*86400});
export const announcements = collection('announcements',{actorId:Id,domainId:Id,title:String,body:String});
export const audits = collection('audit_logs',{actorId:Id,action:String,targetId:String,metadata:Mixed});
audits.schema.index({action:1,targetId:1,createdAt:1});
export const adminSectionReads=collection('admin_section_reads',{adminId:Id,section:String,seenThrough:Date});
adminSectionReads.schema.index({adminId:1,section:1},{unique:true});
export const settings = collection('platform_settings',{key:{type:String,unique:true},signatory:String,siteVersion:String,reviewTime:String,storageDays:Mixed,supportMailDays:Number,referralRewardPaise:Number,showPublicReviews:Boolean,showPortfolios:Boolean,
  siteDisplay:Mixed,showProgramReviews:Boolean,showReviewCount:Boolean,virtualLabsMaintenance:Boolean,maintenance:[String],coordinatorCommission:Mixed,adminActivitySince:Date});
export const coordinatorApplications=collection('coordinator_applications',{
  userId:{type:Id,unique:true},fullName:String,email:String,mobileNumber:String,college:String,collegeKey:String,collegeSlot:{type:Number,enum:[2]},city:String,
  branch:String,year:String,motivation:String,linkedinProfile:String,promotionPlan:String,monthlySignups:Number,
  weeklyHours:Number,outreachSample:String,leadershipExperience:String,status:{type:String,index:true},feedback:String,reviewedBy:Id,reviewedAt:Date,
  termEndsAt:Date,inactivityEndsAt:Date,reapplyUntil:Date,inviteCode:{type:String,unique:true,sparse:true},revision:Number,upiId:String,policyAcceptedAt:Date,telegramClickedAt:Date,
});
coordinatorApplications.schema.index({status:1,termEndsAt:1});
coordinatorApplications.schema.index({status:1,inactivityEndsAt:1});
coordinatorApplications.schema.index({status:1,reapplyUntil:1});
// Existing approvals occupy the first (missing) slot. Only the second uses a number.
coordinatorApplications.schema.index({collegeKey:1,collegeSlot:1},{unique:true,partialFilterExpression:{status:'approved'}});
export async function prepareCoordinatorSlots(){
  const collection=coordinatorApplications.collection;
  const indexes=await collection.indexes();
  if(!indexes.some(i=>i.name==='collegeKey_1'&&i.unique))return;
  // Retire the old constraint only after the replacement index exists.
  await collection.createIndex({collegeKey:1,collegeSlot:1},{unique:true,partialFilterExpression:{status:'approved'}});
  try{await collection.dropIndex('collegeKey_1');}
  catch(error){if((error as {code?:number}).code!==27)throw error;}
}

export const referrals=collection('coordinator_referrals',{
  userId:{type:Id,unique:true},coordinatorId:{type:Id,index:true},revision:Number,
});
export const referralRewards=collection('coordinator_rewards',{
  userId:Id,coordinatorId:Id,paymentId:{type:Id,unique:true},testMode:Boolean,amountPaise:Number,
  earnedAt:Date,reversedAt:Date,active:Boolean,product:String,commissionTerms:Mixed,
});
referralRewards.schema.index({coordinatorId:1,testMode:1,earnedAt:1});
export const coordinatorPayouts=collection('coordinator_payouts',{
  coordinatorId:Id,month:String,testMode:Boolean,amountPaise:Number,reference:String,recordedBy:Id,upiId:String,recipientName:String,college:String,emailTo:String,emailStatus:String,emailNextAt:Date,emailAttempts:Number,emailFirstAt:Date,emailProvider:String,emailFailureStatus:Number,emailRetryExpired:Boolean,
});
coordinatorPayouts.schema.index({coordinatorId:1,testMode:1,createdAt:-1});
coordinatorPayouts.schema.index({emailStatus:1,emailNextAt:1});
export async function preparePayoutIndexes(){
  try{await coordinatorPayouts.collection.dropIndex('coordinatorId_1_testMode_1_month_1');}
  catch(error){if((error as {code?:number}).code!==27)throw error;}
  try{await referralRewards.collection.dropIndex('userId_1_testMode_1_active_1');}
  catch(error){if((error as {code?:number}).code!==27)throw error;}
}
coordinatorPayouts.schema.index({testMode:1,reference:1},{unique:true});
export const promos=collection('certificate_promos',{
  code:{type:String,unique:true},product:String,percent:Number,audience:String,userIds:[Id],maxUsers:Number,used:Number,
  expiresAt:{type:Date,expires:0},bundlePaymentId:{type:Id,unique:true,sparse:true},testMode:Boolean,revokedAt:Date,
});
export const promoRedemptions=collection('certificate_promo_redemptions',{
  promoId:Id,userId:{type:Id,index:true},paymentId:Id,expiresAt:{type:Date,expires:0},
});
promoRedemptions.schema.index({promoId:1,userId:1},{unique:true});
export const companyPayoutSettings=collection('company_payout_settings',{_id:String,managerId:Id,taxBps:Number,gstBps:Number,allocations:[Mixed],revision:Number});
export const employeePayoutHistory=collection('employee_payout_history',{_id:String,entries:[Mixed]});
export const companyPayoutMonths=collection('company_payout_months',{_id:String,report:Mixed,transfers:[Mixed],pdfUploadId:String,revision:Number});
export const companyPayoutArchives=collection('company_payout_archives',{
  _id:String,report:Mixed,pdfUploadId:String,pdfAssetId:String,pdfDeletePending:Boolean,pdfDeletedAt:Date,closedAt:Date,
});
export const portfolios=collection('student_portfolios',{
  userId:{type:Id,unique:true},slug:{type:String,unique:true},content:Mixed,assets:Mixed,revision:Number,
  tier:String,published:Boolean,lastOwnerAt:Date,freeDeadline:Date,freeNotifiedFor:Date,
  internshipClaim:Mixed,paidUntil:Date,paidPaymentId:Id,paidTestMode:Boolean,
});
portfolios.schema.index({freeDeadline:1,_id:1},{partialFilterExpression:{tier:'free'}});
export const portfolioAssetJobs=collection('portfolio_asset_jobs',{_id:String,kind:String,deleteAfter:Date});
portfolioAssetJobs.schema.index({deleteAfter:1});
export const portfolioPayments=collection('portfolio_payments',{
  userId:{type:Id,index:true},portfolioId:Id,portfolioSlug:String,active:Boolean,testMode:Boolean,
  gatewayOrderId:{type:String,unique:true,sparse:true},gatewayPaymentId:{type:String,unique:true,sparse:true},
  payuOrderIds:{type:[String],default:undefined,index:true,sparse:true},
  amountInPaise:Number,currency:String,status:{type:String,index:true},verifiedAt:Date,refundedAt:Date,refundAmount:Number,
  accessUntil:Date,
});
portfolioPayments.schema.index({portfolioId:1,testMode:1,active:1},{unique:true,partialFilterExpression:{active:true}});
portfolioPayments.schema.index({portfolioId:1,testMode:1,createdAt:-1});
export const siteUpdates=collection('site_updates',{
  kind:String,title:String,body:String,imageId:String,imageUrl:String,alt:String,
  startsAt:Date,expiresAt:Date,published:Boolean,frequency:String,revision:Number,link:String,linkLabel:String
});
siteUpdates.schema.index({published:1,expiresAt:1});
siteUpdates.schema.index({expiresAt:1});
export const updateImageJobs=collection('update_image_jobs',{imageId:String});
export async function prepareTaskMinimum(){
  const below={minimumRequiredTasks:{$lt:3}};
  const options={timestamps:false};
  await domains.updateMany(below,{$set:{minimumRequiredTasks:3}},options);
  await domainVersions.updateMany(below,{$set:{minimumRequiredTasks:3}},options);
  await enrollments.updateMany({...below,submissionStatus:{$ne:'approved'},completedAt:null},
    {$set:{minimumRequiredTasks:3}},options);
}
export const models = Object.values(mongoose.models);
export const transaction = <T>(work:()=>Promise<T>) => mongoose.connection.transaction(work);
