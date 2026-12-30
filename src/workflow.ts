import {publicRead} from './public-read.js';
import {httpsLink} from './portfolio-policy.js';
import {dashboardCredentials} from './portfolio-credentials.js';
import {createHash,randomBytes} from 'node:crypto';
import QRCode from 'qrcode';
import {examAttempts,examCertificates} from './models.js';
import {paymentTestMode} from './coordinators.js';
import {randomInt} from 'node:crypto';
import {Router,type Request} from 'express';
import {z} from 'zod';
import {config,rulesVersion} from './config.js';
import {domains,enrollments,domainVersions,notifications,offerLetters,submissions,evaluations,reviews,certificates,certificateVersions,payments,promos,retiredInternshipIds,transaction,users,certificatePerformance} from './models.js';
import {audit,candidateName,duplicate,email,enrollmentCode,ensure,key,noStore,notify,oid,send,signatory,string} from './http.js';
import {accountView,type Account} from './auth.js';
import {applicantCounts} from './participation.js';
import {certificatePdf,offerPdf,recommendationPdf,servePdf} from './documents.js';
import {retainPreviousVersion} from './certificate-history.js';
import {changeCertificateName,reviseCertificate,shiftCalendarMonth,studentNameEditUsed} from './certificate-edits.js';
import {fetchTask} from './storage.js';
import {queueMail} from './email.js';
import {hasSiteReview,programReviewForm} from './review-workflow.js';
import {expiringStages,deleteRejectedApplication,deleteSubmittedInternship,expiredInternship,indiaDay,internshipDeadline,internshipIdFingerprint,openDeadline,refreshInternship,stages,tracking} from './internship-lifecycle.js';

export {stages,tracking};
const openFilter={status:'active'};
const requiredTasks=(row:Record<string,any>)=>Math.max(3,row.minimumRequiredTasks??3);
const domainSelect='_id domainName domainCode category description imageUrl totalTasks minimumRequiredTasks';
export function internshipTerm(approvedAt:Date){
  const startDate=indiaDay(approvedAt);
  const endDate=shiftCalendarMonth(startDate,1);
  return {startDate,endDate,durationMonths:1};
}
export const publicDomains=Router();
const catalogue=publicRead(async()=>domains.aggregate([
    {$match:openFilter},...applicantCounts(),{$sort:{applicantCount:-1,domainName:1,_id:1}},
    {$project:Object.fromEntries([...domainSelect.split(' '),'applicantCount'].map(field=>[field,1]))},
  ]),20000);
export const clearDomains=catalogue.clear;
publicDomains.get('/',async(_req,res)=>{
  send(res,await catalogue.read());
});
publicDomains.get('/:id',async(req,res)=>{
  const domain=await domains.findOne({_id:key(req),...openFilter}).select(domainSelect).lean();
  ensure(domain,404,'This internship is unavailable');send(res,domain);
});
export async function enrollment(req:Request){
  const row=await enrollments.findOne({_id:key(req),userId:req.account._id}).lean();
  ensure(row,404,'Internship enrollment not found');
  const current=await refreshInternship(row);
  ensure(current,404,'Internship enrollment not found');
  return current;
}
const dateNow=()=>new Date();
const offerLetterUnlocked=(account:Account,row:Record<string,any>)=>Boolean(account.officialTelegramClickedAt||row.offerLetterAccessedAt);
export async function studentStats(userId:string){
  const counts=await enrollments.aggregate([
    {$match:{userId: new (enrollments.base.Types.ObjectId)(String(userId))}},
    {$group:{_id:null,applied:{$sum:1},pending:{$sum:{$cond:[{$eq:['$applicationStatus','pending']},1,0]}},
      active:{$sum:{$cond:[{$in:['$internshipStatus',[stages.rules,stages.active,stages.reviewing,stages.revision]]},1,0]}},
      completed:{$sum:{$cond:[{$eq:['$internshipStatus',stages.complete]},1,0]}},
      unlocked:{$sum:{$cond:[{$eq:['$certificatePaymentStatus','paid']},1,0]}}}},
  ]);
  return counts[0]??{applied:0,pending:0,active:0,completed:0,unlocked:0};
}
export const student=Router();
student.get('/dashboard',async(req,res)=>{
  const [stats,recent]=await Promise.all([studentStats(req.account._id),enrollments.find({userId:req.account._id}).sort({updatedAt:-1}).limit(5).lean()]);
  send(res,{stats,recent});
});
const studentCode=(id:unknown)=>'DI-'+createHash('sha256').update('student:'+String(id)).digest('hex').slice(0,16).toUpperCase();
export const employeeCode=(id:unknown)=>'DI-EMP-'+String(id).slice(-10).toUpperCase();
export async function identityQr(userId:unknown){
  // Assign once even if the admin and owner request the card concurrently.
  const owner=await users.findOneAndUpdate({_id:userId,cardToken:{$exists:false}},
    {$set:{cardToken:randomBytes(16).toString('hex')}},{new:true,timestamps:false})
    .select('cardToken').lean()??await users.findById(userId).select('cardToken').lean();
  ensure(owner?.cardToken,404,'ID card unavailable');
  const url=config.PUBLIC_SITE_URL+'/verify-id/'+owner.cardToken;
  return {url,qr:await QRCode.toDataURL(url,{width:240,margin:4})};
}

const adminCode=(id:unknown)=>'DI-ADM-'+createHash('sha256').update('admin:'+String(id)).digest('hex').slice(0,12).toUpperCase();
export async function myIdentityCard(account:Account){
  if(account.role!=='admin')return adminIdentityCard(String(account._id));
  const {fullName,createdAt,email}=account;
  return {kind:'Admin',user:{fullName,createdAt,email},code:adminCode(account._id),...await identityQr(account._id)};
}

export async function verifyIdentity(token:string){
  const unavailable={status:'unavailable'};
  if(!/^[a-f0-9]{32}$/.test(token))return unavailable;
  const owner=await users.findOne({cardToken:token,accountStatus:'active',employeeRemovedAt:null,
    role:{$in:['student','coordinator','employee','admin']}}).select('role fullName createdAt').lean();
  if(!owner)return unavailable;
  const member={fullName:owner.fullName,joined:owner.createdAt};
  if(owner.role==='admin')return {...member,code:adminCode(owner._id),status:'admin'};
  if(owner.role==='employee')return {...member,code:employeeCode(owner._id),status:'employee'};
  const rows=await enrollments.find({userId:owner._id,applicationStatus:'approved',certificateStatus:{$ne:'revoked'}})
    .select('internshipStatus deadlineAt').lean();
  const intern=rows.some(row=>!expiredInternship(row));
  return {...member,code:studentCode(owner._id),status:intern?'intern':'student'};
}

export async function adminIdentityCard(id:string){
  const account=await users.findOne({_id:id,role:{$in:['student','coordinator','employee']}})
    .select('fullName email role createdAt studentDetails.college').lean();
  ensure(account,404,'ID card unavailable for this account');
  const employee=account.role==='employee';
  const code=employee?employeeCode(account._id):studentCode(account._id);
  const user={fullName:account.fullName,createdAt:account.createdAt};
  const {qr}=await identityQr(account._id);
  if(employee)return {kind:'Employee',user:{...user,email:account.email},code,qr};
  const college=account.studentDetails?.college??(await enrollments.findOne({userId:account._id})
    .sort({createdAt:-1}).select('applicationDetails.college').lean())?.applicationDetails?.college;
  return {kind:'Student',user,college,code,qr};
}
student.get('/dashboard/card',async(req,res)=>{
  noStore(res);
  send(res,await identityQr(req.account._id));
});
const socialProfile=(host:RegExp,path:RegExp,label:string)=>z.union([
  z.literal(''),httpsLink.pipe(z.string().refine(link=>{
    const url=new URL(link);
    return !url.port&&host.test(url.hostname)&&path.test(url.pathname);
  },'Enter a valid '+label+' profile URL')),
]);
const profileFields=z.object({
  college:z.string().trim().max(150),course:z.string().trim().max(100),
  courseYear:z.string().trim().max(40),branch:z.string().trim().max(100),
  github:socialProfile(/^(www\.)?github\.com$/, /^\/[a-z0-9-]{1,39}\/?$/i,'GitHub'),
  linkedin:socialProfile(/^([a-z]{2}\.|www\.)?linkedin\.com$/, /^\/in\/[^/]+\/?$/,'LinkedIn'),
  website:z.union([z.literal(''),httpsLink]),
}).strict();
const privateProfile=(userId:unknown)=>users.findById(userId).select('studentDetails').lean();
function profileView(account:Account,owner:Record<string,any>|null,latest?:Record<string,any>){
  const details=owner?.studentDetails??{};
  const education={college:details.college??latest?.college??'',course:details.course??latest?.course??'',
    courseYear:details.courseYear??latest?.courseYear??'',branch:details.branch??''};
  const fields=[account.fullName,account.email,account.mobileNumber,account.emailVerified,...Object.values(education),details.github||details.linkedin||details.website];
  return {...education,github:details.github??'',linkedin:details.linkedin??'',website:details.website??'',
    completion:Math.round(100*fields.filter(Boolean).length/fields.length)};
}
student.get('/dashboard/learning',async(req,res)=>{
  noStore(res);
  const userId=req.account._id;
  const [rows,credentials,exams,work,reviewed,reviewExams,owner]=await Promise.all([
    enrollments.find({userId}).select('domainId domainName applicationStatus applicationDate approvedAt applicationDetails.college applicationDetails.course applicationDetails.courseYear createdAt internshipStatus rulesAcceptedAt offerLetterAccessedAt taskDocumentAccessedAt latestSubmissionId submissionStatus certificatePaymentStatus certificateStatus reviewSubmitted completedAt deadlineAt reapplyUntil updatedAt').sort({updatedAt:-1}).lean(),
    dashboardCredentials(userId),
    examAttempts.find({userId}).select('examId examName active startedAt submittedAt deadline passed').sort({createdAt:-1}).lean(),
    submissions.find({userId}).select('enrollmentId status submittedAt reviewedAt performance').lean(),
    hasSiteReview(userId),
    examCertificates.find({userId,status:'issued',requiresSiteReview:true,testMode:paymentTestMode()}).select('examId examName -_id').lean(),
    privateProfile(userId),
  ]);
  const now=new Date();
  const learning=rows.map(({applicationDetails,...row})=>{
    const expired=expiredInternship(row,now);
    const reapplyUntil=expired?(row.reapplyUntil??new Date(+row.deadlineAt+3*86400000)):undefined;
    return {...row,expired,reapplyUntil,canReapply:Boolean(reapplyUntil&&reapplyUntil>now),
      timed:!expired&&expiringStages.some(stage=>stage===row.internshipStatus)};
  });
  const latest=rows.reduce<typeof rows[number]|undefined>((prev,row)=>!prev||row.createdAt>prev.createdAt?row:prev,undefined);
  const profile=profileView(req.account,owner,latest?.applicationDetails);
  send(res,{rows:learning,credentials,exams,work,reviewed,reviewExams:reviewed?[]:reviewExams,
    college:profile.college,profileCompletion:profile.completion,studentCode:studentCode(userId)});
});
student.get('/profile',async(req,res)=>{
  noStore(res);
  const [stats,history,owner]=await Promise.all([studentStats(req.account._id),
    enrollments.find({userId:req.account._id}).select('studentInternshipId domainName applicationDetails.college applicationDetails.course applicationDetails.courseYear').sort({createdAt:-1}).lean(),
    privateProfile(req.account._id)]);
  const ids=history.map(({_id,studentInternshipId,domainName})=>({_id,studentInternshipId,domainName}));
  send(res,{...accountView(req.account),...profileView(req.account,owner,history[0]?.applicationDetails),stats,ids});
});
student.patch('/profile',async(req,res)=>{
  const input=z.object({fullName:candidateName,details:profileFields.optional(),email:email.optional(),currentPassword:z.string().max(100).optional()}).strict().parse(req.body);
  const update:Record<string,unknown>={fullName:input.fullName};
  if(input.details)update.studentDetails=input.details;
  const user=await users.findById(req.account._id).select('+passwordHash');
  ensure(user,404,'Account unavailable');
  if(input.email&&input.email!==user.email){
    const bcrypt=(await import('bcryptjs')).default;
    ensure(input.currentPassword&&await bcrypt.compare(input.currentPassword,user.passwordHash),403,'Confirm your password to change your email');
    Object.assign(update,{email:input.email,emailVerified:false});
  }
  try{
    const result=await users.updateOne({_id:user._id,passwordHash:user.passwordHash},{$set:update});
    ensure(result.matchedCount,409,'Your account changed. Sign in and try again');
  }catch(error){if(duplicate(error)) ensure(false,409,'This email is already in use');throw error;}
  send(res,{updated:true});
});
const application=z.object({
  domainId:oid,fullName:candidateName,email,gender:z.enum(['Woman','Man','Non-binary','Other','Prefer not to say']),
  college:string(2,150),course:string(2,100),courseYear:string(1,40),
}).strict();
const internshipLimit=2;
const internshipLimitMessage='You can have up to two internships at a time. Complete one to make room for another.';
const occupiedStages=[
  stages.pending,stages.rules,stages.active,stages.reviewing,stages.revision,stages.denied,stages.expired,
];
function countInternshipSlots(userId:unknown,excludeId?:unknown){
  return enrollments.countDocuments({
    userId,internshipStatus:{$in:occupiedStages},submissionStatus:{$ne:'approved'},
    ...(excludeId?{_id:{$ne:excludeId}}:{}),
  });
}
async function requireInternshipSlot(userId:unknown,excludeId?:unknown){
  // Write to the same account in both transactions so concurrent requests cannot claim the same slot.
  const result=await users.updateOne({_id:userId,accountStatus:'active'},{$inc:{internshipApplicationRevision:1}},{timestamps:false});
  ensure(result.matchedCount,403,'Account unavailable');
  ensure(await countInternshipSlots(userId,excludeId)<internshipLimit,409,internshipLimitMessage);
}
student.get('/applications/availability',async(req,res)=>{
  const used=await countInternshipSlots(req.account._id);
  noStore(res);
  send(res,{used,limit:internshipLimit,message:used>=internshipLimit?internshipLimitMessage:null});
});
student.post('/applications',async(req,res)=>{
  const input=application.parse(req.body);
  for(let attempt=0;attempt<8;attempt++){
    try{
      const row=await transaction(async()=>{
        await requireInternshipSlot(req.account._id);
        const domain=await domains.findOne({_id:input.domainId,...openFilter});
        ensure(domain,409,'This domain is closed to applications');
        const {domainId,...details}=input;
        const id='DI/'+domain.domainCode+'/'+randomInt(1_000_000).toString().padStart(6,'0');
        if(await retiredInternshipIds.exists({_id:internshipIdFingerprint(id)}))return null;
        await domains.updateOne({_id:domain._id},{$inc:{applicationCount:1}},{timestamps:false});
        const applicationDate=dateNow();
        const row=await enrollments.create({
          durationMonths:1,
          userId:req.account._id,domainId,domainVersionId:domain.currentVersion,domainName:domain.domainName,domainCode:domain.domainCode,
          imageUrl:domain.imageUrl,totalTasks:domain.totalTasks,minimumRequiredTasks:requiredTasks(domain),
          taskVersion:domain.version,studentInternshipId:id,applicationDetails:{...details,mobileNumber:req.account.mobileNumber},
          active:true,applicationStatus:'pending',internshipStatus:stages.pending,applicationDate,submissionVersion:0,
        });
        await notify(req.account._id,'Application submitted',domain.domainName+' is under review.',tracking(row._id));
        return row;
      });
      if(row){clearDomains();return send(res,row,201);}
    }catch(error){
      if(duplicate(error,'studentInternshipId')) continue;
      if(duplicate(error,'domainId')) ensure(false,409,'You already have an application for this internship');
      throw error;
    }
  }
  ensure(false,503,'An internship ID could not be reserved. Please retry');
});
student.get('/enrollments',async(req,res)=>{
  const page=z.coerce.number().int().min(1).max(10000).default(1).parse(req.query.page);
  const filter={userId:req.account._id};
  const [items,total]=await Promise.all([enrollments.find(filter).sort({createdAt:-1}).skip((page-1)*20).limit(20).lean(),enrollments.countDocuments(filter)]);
  const visible=await Promise.all(items.map(async row=>{
    const certificate=needsPaidCertificate(row)?await paidCertificate(row):null;
    return {...row,...(certificate?{certificateStatus:certificate.status}:{}),offerLetterUnlocked:offerLetterUnlocked(req.account,row)};
  }));
  send(res,{items:visible,total,page,limit:20});
});
student.get('/enrollments/:id',async(req,res)=>{
  const row=await enrollment(req);
  const [history,certificate,payment,siteReviewSubmitted]=await Promise.all([
    submissions.find({enrollmentId:row._id}).sort({submissionVersion:-1}).lean(),
    paidCertificate(row),
    payments.findOne({enrollmentId:row._id}).select('status amountInPaise plan labPromoCode').lean(),
    hasSiteReview(row.userId),
  ]);
  const nameEditUsed=Boolean(certificate&&await studentNameEditUsed(row._id,certificate.studentNameEditedAt));
  const promo=payment?.status==='paid'&&payment.labPromoCode?await promos.findOne({bundlePaymentId:payment._id,userIds:row.userId})
    .select('code used expiresAt revokedAt').lean():null;
  const labPromo=promo&&!promo.revokedAt?{code:promo.code,used:Boolean(promo.used),expiresAt:promo.expiresAt} : undefined;
  if(certificate)delete certificate.studentNameEditedAt;
  send(res,{...row,history,certificate,payment,labPromo,siteReviewSubmitted,nameEditUsed,...(certificate?{certificateStatus:certificate.status}:{}),
    offerLetterUnlocked:offerLetterUnlocked(req.account,row),serverTime:dateNow()});
});
student.post('/telegram-click',async(req,res)=>{
  z.object({}).strict().parse(req.body??{});
  await users.updateOne({_id:req.account._id,officialTelegramClickedAt:{$exists:false}},
    {$set:{officialTelegramClickedAt:dateNow()}},{timestamps:false});
  send(res,{recorded:true});
});
student.post('/enrollments/:id/reapply',async(req,res)=>{
  z.object({}).strict().parse(req.body??{});
  const row=await enrollment(req);
  ensure(row.internshipStatus===stages.expired&&row.resumeStage,409,'This internship cannot be reapplied to');
  await transaction(async()=>{
    await requireInternshipSlot(req.account._id,row._id);
    const now=dateNow();
    const updated=await enrollments.findOneAndUpdate({_id:row._id,userId:req.account._id,
      internshipStatus:stages.expired,reapplyUntil:{$gt:now},resumeStage:row.resumeStage,
    },{$set:{internshipStatus:row.resumeStage,deadlineAt:internshipDeadline(now),deadlineNotices:[]},
      $unset:{expiredAt:1,reapplyUntil:1,resumeStage:1}});
    ensure(updated,409,'This internship cannot be reapplied to. Refresh your tracker to check its status.');
    await notify(row.userId,'Internship resumed','Your saved progress is available and you have another month.',tracking(row._id));
  });
  send(res,{resumed:true});
});
student.post('/enrollments/:id/accept-rules',async(req,res)=>{
  z.object({accepted:z.literal(true),version:z.literal(rulesVersion)}).strict().parse(req.body);
  const row=await enrollment(req);
  await transaction(async()=>{
    const changed=await enrollments.findOneAndUpdate({_id:row._id,internshipStatus:stages.rules,...openDeadline()},{$set:{rulesAcceptedAt:dateNow(),rulesVersion,internshipStatus:stages.active}});
    ensure(changed,409,'Rules are unavailable or already accepted');
    const instructions=req.account.officialTelegramClickedAt?'Download your personalized offer letter.':'Open your internship tracker and click Join Telegram to unlock your personalized offer letter.';
    await notify(row.userId,'Offer letter ready',instructions,tracking(row._id));
    await queueMail(row.userId,'internships','Your DInterns offer letter is ready',{
      lines:[instructions,'Student Internship ID: '+row.studentInternshipId],href:tracking(row._id),action:'Open Internship Tracker',
    });
  });
  send(res,{accepted:true});
});
function requireDocumentHeader(req:Request){ensure(req.get('X-DInterns')==='web',403,'Open the document from your dashboard');}
student.get('/enrollments/:id/offer-letter',async(req,res)=>{
  requireDocumentHeader(req);
  const row=await enrollment(req);
  ensure(row.rulesAcceptedAt&&row.startDate&&row.endDate,409,'Accept the internship rules first');
  ensure(offerLetterUnlocked(req.account,row),409,'Click Join Telegram in your internship tracker to unlock your offer letter');
  const data=await transaction(async()=>{
    const current=await enrollments.findById(row._id);
    ensure(current,404,'Internship enrollment not found');
    ensure(!expiredInternship(current),409,'Reapply to reopen this internship');
    let letter=await offerLetters.findOne({enrollmentId:row._id});
    if(!letter){
      const now=dateNow();
      letter=await offerLetters.create({
        enrollmentId:row._id,candidateName:current.applicationDetails.fullName,domainName:current.domainName,
        studentInternshipId:current.studentInternshipId,startDate:current.startDate,endDate:current.endDate,durationWeeks:current.durationWeeks,durationMonths:current.durationMonths,
        issueDate:now,signatory:await signatory(),reference:'OL/'+current.studentInternshipId,
      });
      await enrollments.updateOne({_id:row._id},{$set:{offerLetterIssuedAt:now}});
    }
    const certificate=await certificates.findOne({enrollmentId:row._id}).select('candidateName domainName startDate endDate -_id').lean();
    return {...letter.toObject(),...certificate};
  });
  const pdf=await offerPdf(data);
  await transaction(async()=>{
    const current=await enrollments.findById(row._id);
    ensure(current&&!expiredInternship(current),409,'Reapply to reopen this internship');
    const result=await enrollments.updateOne({_id:row._id,offerLetterAccessedAt:{$exists:false}},{$set:{offerLetterAccessedAt:dateNow()}});
    if(result.modifiedCount) await notify(row.userId,'Task document available','Your internship tasks are ready to download.',tracking(row._id));
    await audit(row.userId,'offer.access',row._id);
  });
  servePdf(req,res,pdf,'DInterns-Offer-Letter');
});
student.get('/enrollments/:id/tasks',async(req,res)=>{
  requireDocumentHeader(req);
  const row=await enrollment(req);
  ensure(!expiredInternship(row),409,'Reapply to reopen this internship');
  ensure(row.offerLetterAccessedAt,409,'Access your offer letter first');
  const version=await domainVersions.findById(row.domainVersionId).select('+taskPdfPublicId');
  ensure(version?.taskPdfPublicId,404,'The task document is unavailable');
  const bytes=await fetchTask(version.taskPdfPublicId);
  await transaction(async()=>{
    const current=await enrollments.findById(row._id);
    ensure(current&&!expiredInternship(current),409,'Reapply to reopen this internship');
    await enrollments.updateOne({_id:row._id,taskDocumentAccessedAt:{$exists:false}},{$set:{taskDocumentAccessedAt:dateNow()}});
    await audit(row.userId,'tasks.access',row._id);
  });
  servePdf(req,res,bytes,'DInterns-Tasks-v'+row.taskVersion);
});
const webLink=z.string().trim().max(2048).transform((value,ctx)=>{
  const url=URL.parse(value);
  if(!/^https?:\/\//i.test(value)||!url?.hostname||url.username||url.password){
    ctx.addIssue({code:'custom',message:'Enter a valid HTTP or HTTPS link without embedded credentials'});
    return z.NEVER;
  }
  return url.href;
});
function projectLinkKey(value:string){
  const url=new URL(value);
  if(url.host==='github.com'&&/^\/[\w-]+\/[\w.-]+\/?$/.test(url.pathname)){
    return 'github.com'+url.pathname.toLowerCase().replace(/\/$/,'').replace(/\.git$/,'');
  }
  return value;
}
const submissionForm=z.object({certificateName:candidateName,taskLinks:z.array(webLink).min(3,'Submit at least 3 distinct project links').max(20),linkedinPostLink:webLink.optional(),confirmed:z.literal(true)}).strict();
const submissionStages=[stages.active,stages.revision];
type SubmissionDraft=Omit<z.infer<typeof submissionForm>,'confirmed'>;

function submissionTarget(row:Record<string,any>){
  return {_id:row._id,submissionVersion:row.submissionVersion,internshipStatus:{$in:submissionStages},taskDocumentAccessedAt:{$exists:true}};
}

export const internshipPaymentStage={internshipStatus:stages.payment,submissionStatus:'approved',
  certificatePaymentStatus:{$nin:['paid','refunded']}};

export function submissionReceipt(payment:Record<string,any>){
  const originalAmountInPaise=payment.originalAmountInPaise??payment.amountInPaise;
  return {amountInPaise:payment.amountInPaise,originalAmountInPaise,discountInPaise:originalAmountInPaise-payment.amountInPaise,
    promoCode:payment.promoCode,testMode:payment.testMode};
}

// Legacy captures may still submit a draft saved under the old checkout flow.
export async function publishSubmission(row:Record<string,any>,draft:SubmissionDraft,payment?:Record<string,any>,verifiedCheckout=false){
  const filter={...submissionTarget(row),...(verifiedCheckout?{internshipStatus:row.internshipStatus}:openDeadline())};
  const updated=await enrollments.findOneAndUpdate(filter,{
    $inc:{submissionVersion:1},$set:{internshipStatus:stages.reviewing,submissionStatus:'pending',...(payment?{certificatePaymentStatus:'paid'}:{})},
    $unset:{submissionDraft:1,expiredAt:1,reapplyUntil:1,resumeStage:1},
  },{new:true});
  ensure(updated,409,'This internship is not ready for submission');
  const submission=await submissions.create({
    ...draft,enrollmentId:row._id,userId:row.userId,linkedinAlternative:row.linkedinAlternative,
    submissionVersion:updated.submissionVersion,status:'pending',submittedAt:dateNow(),...(payment?{paymentReceipt:submissionReceipt(payment)}:{}),
  });
  await enrollments.updateOne({_id:row._id},{$set:{latestSubmissionId:submission._id}});
  await notify(row.userId,'Submission received','Your projects are awaiting evaluation.',tracking(row._id));
  const admins=await users.find({role:'admin',accountStatus:'active'}).select('_id').lean();
  if(admins.length) await notifications.insertMany(admins.map(admin=>({userId:admin._id,title:'Projects ready for review',body:row.studentInternshipId,href:'/admin/submissions?record='+submission._id})));
  return submission;
}

student.post('/enrollments/:id/submissions',async(req,res)=>{
  const {certificateName,taskLinks,linkedinPostLink}=submissionForm.parse(req.body);
  const row=await enrollment(req);
  ensure(!expiredInternship(row),409,'Reapply before submitting your tasks');
  ensure(new Set(taskLinks.map(projectLinkKey)).size===taskLinks.length,400,'Submit distinct project links');
  const minimum=requiredTasks(row),maximum=Math.max(3,row.totalTasks);
  ensure(taskLinks.length>=minimum&&taskLinks.length<=maximum,400,'Submit between '+minimum+' and '+maximum+' tasks');
  ensure(linkedinPostLink||row.linkedinAlternative,400,'Provide an offer-letter link or request an alternative through support');
  const draft={certificateName,taskLinks,linkedinPostLink};
  const result=await transaction(async()=>{
    const payment=await payments.findOne({enrollmentId:row._id,userId:row.userId});
    return publishSubmission(row,draft,payment?.status==='paid'?payment:undefined);
  });
  send(res,result,201);
});

export async function issueCertificate(row:Record<string,any>,actorId:unknown){
  const existing=await certificates.findOne({enrollmentId:row._id});
  if(existing)return existing;
  const payment=await payments.findOne({enrollmentId:row._id,status:'paid'});
  const project=await submissions.findOne({_id:row.latestSubmissionId,status:'approved'});
  ensure(payment&&project&&row.startDate&&row.endDate,409,'Certificate requirements are incomplete');
  const fields={enrollmentId:row._id,userId:row.userId,certificateId:row.studentInternshipId,candidateName:project.certificateName,
    domainName:row.domainName,startDate:row.startDate,endDate:row.endDate,issueDate:dateNow(),documentVersion:1,paymentId:payment._id,status:'issued',signatory:await signatory(),performance:project.performance};
  const certificate=await certificates.create(fields);
  await certificateVersions.create(fields);
  await enrollments.updateOne({_id:row._id},{$set:{certificateStatus:'issued'}});
  await notify(row.userId,'Certificate available','Your completion certificate is ready to download.',tracking(row._id));
  await queueMail(row.userId,'certificates','Your internship certificate is ready',{
    lines:['Your '+row.domainName+' internship certificate is ready to download. Complete your reviews to unlock the letter of recommendation.','Certificate ID: '+certificate.certificateId],
    href:tracking(row._id),action:'View Internship Documents',
  });
  await audit(actorId,'certificate.issue',certificate._id);
  return certificate;
}

function needsPaidCertificate(row:Record<string,any>){
  return row.internshipStatus===stages.review&&row.submissionStatus==='approved'&&row.certificatePaymentStatus==='paid'&&
    !['issued','revoked'].includes(row.certificateStatus)&&row.latestSubmissionId&&row.startDate&&row.endDate;
}

async function paidCertificate(row:Record<string,any>){
  const fields='status issueDate certificateId documentVersion candidateName domainName startDate endDate studentNameEditedAt';
  const existing=await certificates.findOne({enrollmentId:row._id}).select(fields).lean();
  if(existing||!needsPaidCertificate(row))return existing;
  // Materialize certificates for users who paid before the old review gate was removed.
  await transaction(async()=>{
    const current=await enrollments.findOneAndUpdate({_id:row._id,internshipStatus:stages.review,
      submissionStatus:'approved',certificatePaymentStatus:'paid',certificateStatus:{$nin:['issued','revoked']}},
      {$set:{certificateStatus:'issuing'}},{new:true});
    if(current)await issueCertificate(current,current.userId);
  });
  return certificates.findOne({enrollmentId:row._id}).select(fields).lean();
}

async function unlockRecommendation(row:Record<string,any>){
  await enrollments.updateOne({_id:row._id},{$set:{internshipStatus:stages.available}});
  await notify(row.userId,'Letter of recommendation available','Download your letter of recommendation from your internship tracker.',tracking(row._id));
}
student.post('/enrollments/:id/review',async(req,res)=>{
  const input=programReviewForm.parse(req.body);
  const row=await enrollment(req);
  await transaction(async()=>{
    ensure(await hasSiteReview(row.userId),409,'Submit your site review first');
    const changed=await enrollments.findOneAndUpdate({_id:row._id,internshipStatus:stages.review,certificatePaymentStatus:'paid'},{$set:{reviewSubmitted:true}});
    ensure(changed,409,'A verified certificate payment is required before submitting a review');
    await reviews.create({...input,text:input.experience,kind:'program',enrollmentId:row._id,userId:row.userId,displayName:row.applicationDetails.fullName,domainName:row.domainName,moderation:'pending'});
    await issueCertificate(row,req.account._id);
    await unlockRecommendation(row);
  });
  send(res,{available:true},201);
});
student.post('/enrollments/:id/:document/reissue',async(req,res)=>{
  const document=z.enum(['offer-letter','recommendation-letter','certificate']).parse(req.params.document);
  const enrollmentId=key(req),userId=req.account._id,issueDate=indiaDay(new Date());
  await transaction(async()=>{
    const row=await enrollments.findOne({_id:enrollmentId,userId,applicationStatus:'approved'}).lean();
    ensure(row,404,'Internship not found');
    if(document==='offer-letter'){
      ensure(row.rulesAcceptedAt&&offerLetterUnlocked(req.account,row)&&!expiredInternship(row),409,'This offer letter is unavailable');
      const updated=await offerLetters.updateOne({enrollmentId},{$set:{issueDate}});
      ensure(updated.matchedCount,404,'Open your offer letter first');
      await enrollments.updateOne({_id:enrollmentId},{$set:{offerLetterIssuedAt:issueDate}});
    }else{
      const cert=await certificates.findOne({enrollmentId,userId,status:'issued'}).lean();
      ensure(cert&&await payments.exists({_id:cert.paymentId,userId,enrollmentId,status:'paid'}),404,'Certificate unavailable');
      const filter={_id:cert._id,status:'issued',documentVersion:cert.documentVersion};
      if(document==='recommendation-letter'){
        ensure(row.reviewSubmitted||row.reviewAssistance,409,'Complete your reviews first');
        await certificates.updateOne(filter,{$set:{recommendationIssueDate:issueDate}});
      }else if(cert.issueDate.getTime()!==issueDate.getTime()){
        const fields={issueDate,documentVersion:cert.documentVersion+1,correctionReason:'Student requested reissue'};
        const updated=await certificates.updateOne(filter,{$set:{...fields,recommendationIssueDate:cert.recommendationIssueDate??cert.issueDate}});
        ensure(updated.modifiedCount,409,'Certificate changed. Refresh and try again.');
        await retainPreviousVersion(enrollmentId,fields.documentVersion,new Date());
        const {_id,createdAt,updatedAt,revokedAt,revocationReason,studentNameEditedAt,...previous}=cert;
        await certificateVersions.create({...previous,...fields,reissuedBy:userId});
      }
    }
    await audit(userId,'document.reissue',row._id,{document,issueDate});
  });
  send(res,{issueDate});
});
student.patch('/enrollments/:id/certificate/name',changeCertificateName);
student.get(['/enrollments/:id/certificate','/enrollments/:id/recommendation-letter'],async(req,res)=>{
  requireDocumentHeader(req);
  const recommendation=req.path.endsWith('/recommendation-letter');
  const row=await enrollment(req);
  if(recommendation)ensure(row.reviewSubmitted||row.reviewAssistance,404,'Complete both reviews to download your letter of recommendation');
  else await paidCertificate(row);
  const certificate=await certificates.findOne({enrollmentId:row._id,status:'issued'}).lean();
  ensure(certificate,404,'A valid certificate is not available');
  const paid={_id:certificate.paymentId,enrollmentId:row._id,status:'paid'};
  ensure(await payments.exists(paid),404,'A valid certificate is not available');
  const pdf=await (recommendation?recommendationPdf({...certificate,issueDate:certificate.recommendationIssueDate??certificate.issueDate}):certificatePdf(certificate));
  await transaction(async()=>{
    const stillValid=await certificates.exists({_id:certificate._id,status:'issued',documentVersion:certificate.documentVersion});
    ensure(stillValid&&await payments.exists(paid),409,'The certificate changed. Refresh before downloading');
    if(recommendation&&req.query.view!=='1')await enrollments.updateOne({_id:row._id,internshipStatus:stages.available},{$set:{internshipStatus:stages.complete,completedAt:dateNow()}});
    await audit(row.userId,recommendation?'recommendation.access':'certificate.access',certificate._id);
  });
  servePdf(req,res,pdf,recommendation?'DInterns-Letter-of-Recommendation':'DInterns-Certificate');
});

export const decisions=Router();
const deletionConfirmation=z.object({confirmInternshipId:enrollmentCode}).strict();
decisions.delete('/submissions/:id',async(req,res)=>{
  const {confirmInternshipId}=deletionConfirmation.parse(req.body);
  await deleteSubmittedInternship(key(req),confirmInternshipId,req.account._id);
  send(res,{deleted:true});
});
decisions.delete('/applications/:id',async(req,res)=>{
  const {confirmInternshipId}=deletionConfirmation.parse(req.body);
  await deleteRejectedApplication(key(req),confirmInternshipId,req.account._id);
  send(res,{deleted:true});
});
decisions.post('/applications/:id/approve',async(req,res)=>{
  z.object({}).strict().parse(req.body??{});
  await transaction(async()=>{
    const row=await enrollments.findOne({_id:key(req),applicationStatus:'pending'});
    ensure(row,409,'Application has already been reviewed');
    const approvedAt=dateNow(),term=internshipTerm(approvedAt);
    const changed=await enrollments.updateOne({_id:row._id,applicationStatus:'pending'},{$set:{
      ...term,applicationStatus:'approved',internshipStatus:stages.rules,approvedAt,approvedBy:req.account._id,
      deadlineAt:internshipDeadline(approvedAt),deadlineNotices:[],
    }});
    ensure(changed.modifiedCount,409,'Application has already been reviewed');
    await notify(row.userId,'Application approved','Review and accept your internship guidelines.',tracking(row._id));
    await queueMail(row.userId,'internships','Your internship application was approved',{
      lines:['Congratulations! Your application for '+row.domainName+' has been approved.','Accept the internship guidelines in your dashboard to unlock your offer letter.'],
      href:tracking(row._id),action:'Open Internship Dashboard',
    });
    await audit(req.account._id,'application.approve',row._id,term);
  });
  send(res,{updated:true});
});
decisions.post('/applications/:id/reject',async(req,res)=>{
  const {reason,reapply}=z.object({reason:string(3,2000),reapply:z.boolean().default(false)}).strict().parse(req.body);
  await transaction(async()=>{
    const row=await enrollments.findOneAndUpdate({_id:key(req),applicationStatus:'pending'},{$set:{applicationStatus:'rejected',internshipStatus:stages.rejected,decisionReason:reason,active:!reapply}});
    ensure(row,409,'Application has already been reviewed');
    await notify(row.userId,'Application rejected',reason,tracking(row._id));
    await audit(req.account._id,'application.reject',row._id,{reason,reapply});
  });
  send(res,{updated:true});
});
decisions.post('/applications/:id/linkedin-alternative',async(req,res)=>{
  const {instructions}=z.object({instructions:string(5,1000)}).strict().parse(req.body);
  await transaction(async()=>{
    const row=await enrollments.findOneAndUpdate({_id:key(req),applicationStatus:'approved',internshipStatus:{$in:[stages.rules,stages.active,stages.revision]}},{$set:{linkedinAlternative:instructions}});
    ensure(row,409,'The internship is not eligible for a LinkedIn alternative');
    await notify(row.userId,'LinkedIn alternative approved',instructions,tracking(row._id));
    await audit(req.account._id,'application.linkedin_alternative',row._id,{instructions});
  });
  send(res,{updated:true});
});
decisions.post('/applications/:id/review-assistance',async(req,res)=>{
  const {reason}=z.object({reason:string(5,1000)}).strict().parse(req.body);
  await transaction(async()=>{
    const row=await enrollments.findOneAndUpdate({_id:key(req),internshipStatus:stages.review,certificatePaymentStatus:'paid'},{$set:{reviewAssistance:{reason,actorId:req.account._id,at:dateNow()}}});
    ensure(row,409,'This enrollment is not eligible for review assistance');
    await issueCertificate(row,req.account._id);
    await unlockRecommendation(row);
    await audit(req.account._id,'certificate.review_assistance',row._id,{reason});
  });
  send(res,{updated:true});
});
function submissionReviewMail(decision:'approved'|'revision'|'rejected',paid:boolean){
  if(decision==='approved')return {
    subject:'Your internship tasks have been approved',
    result:'Approved',
    message:'Congratulations! Your project submission meets the internship requirements.',
    next:paid?'Your certificate is ready. Download it from your internship tracker, then complete your reviews to access your letter of recommendation.':
      'Open your internship tracker to choose a certificate plan and complete payment. You can then download your certificate.',
    action:paid?'View Certificate':'Unlock Certificate',
  };
  if(decision==='revision')return {
    subject:'Revision requested for your internship tasks',
    result:'Revision required',
    message:'Your reviewer has requested changes to your project submission.',
    next:'Update the tasks marked for changes and check that your project links work. Open your tracker to check your deadline and submit the revised work.',
    action:'Review and Revise Tasks',
  };
  return {
    subject:'Your internship task submission was rejected',
    result:'Rejected',
    message:'Your submission did not meet the internship requirements. The reviewer’s feedback below explains the decision.',
    next:'If you have questions about this decision, contact support@'+config.MAIL_DOMAIN+' with your internship ID.',
    action:'View Review Details',
  };
}

decisions.post('/submissions/:id/review',async(req,res)=>{
  const input=z.object({decision:z.enum(['approved','rejected','revision']),feedback:string(3,2000),
    // Allow revision or rejection of older two-link submissions. Approval still requires three.
    tasks:z.array(z.enum(['Accepted','Rejected','Needs Improvement'])).min(2).max(20),performance:z.enum(certificatePerformance).optional(),
  }).strict().parse(req.body);
  await transaction(async()=>{
    const work=await submissions.findOne({_id:key(req),status:'pending'});
    ensure(work,409,'Submission has already been reviewed');
    const row=await enrollments.findOne({_id:work.enrollmentId,latestSubmissionId:work._id,internshipStatus:stages.reviewing});
    ensure(row,409,'This submission is no longer awaiting review');
    ensure(input.tasks.length===work.taskLinks.length,400,'Evaluate each submitted project');
    if(input.decision==='approved'){
      ensure(input.tasks.filter(task=>task==='Accepted').length>=requiredTasks(row),400,'Accept at least '+requiredTasks(row)+' tasks before approving');
      ensure(input.performance,400,'Choose Good or Excellent before approving');
    }else ensure(!input.performance,400,'Performance can be assigned only when approving');
    await evaluations.create({submissionId:work._id,reviewedBy:req.account._id,...input});
    await submissions.updateOne({_id:work._id},{$set:{status:input.decision,feedback:input.feedback,reviewedBy:req.account._id,reviewedAt:dateNow(),performance:input.performance}});
    const outcome={approved:row.certificatePaymentStatus==='paid'?stages.review:stages.payment,rejected:stages.denied,revision:stages.revision}[input.decision];
    const now=dateNow();
    const resumeWindow=input.decision!=='approved'&&row.deadlineAt&&row.deadlineAt<now?{deadlineAt:now}:{};
    await enrollments.updateOne({_id:row._id},{$set:{internshipStatus:outcome,submissionStatus:input.decision,...resumeWindow}});
    if(outcome===stages.review)await issueCertificate(row,req.account._id);
    await notify(row.userId,outcome,input.feedback,tracking(row._id));
    const mail=submissionReviewMail(input.decision,row.certificatePaymentStatus==='paid');
    const details:[string,string][]=[
      ['Internship',row.domainName],['Internship ID',row.studentInternshipId],['Decision',mail.result],
    ];
    if(input.performance)details.push(['Performance',input.performance]);
    input.tasks.forEach((status,index)=>details.push(['Task '+(index+1),status]));
    await queueMail(row.userId,'internships',mail.subject,{
      lines:[mail.message,'Reviewer feedback\n'+input.feedback],
      details,note:mail.next,href:tracking(row._id),action:mail.action,
    });
    await audit(req.account._id,'submission.'+input.decision,work._id);
  });
  send(res,{updated:true});
});
decisions.patch('/submissions/:id/performance',async(req,res)=>{
  const {performance}=z.object({performance:z.enum(certificatePerformance)}).strict().parse(req.body);
  await transaction(async()=>{
    const work=await submissions.findOneAndUpdate({_id:key(req),status:'approved',performance:{$nin:certificatePerformance}},{$set:{performance}});
    ensure(work,409,'Only an approved submission without a performance rating can be rated here');
    const row=await enrollments.findOneAndUpdate({_id:work.enrollmentId,latestSubmissionId:work._id},{$set:{updatedAt:dateNow()}});
    ensure(row,409,'This submission is no longer the latest review');
    await evaluations.updateOne({submissionId:work._id},{$set:{performance}});
    const certificate=await certificates.findOne({enrollmentId:row._id,status:'issued'});
    if(certificate)await reviseCertificate(certificate,{performance},'Performance assigned by the task reviewer',undefined,req.account._id);
    await audit(req.account._id,'submission.performance',work._id,{performance});
  });
  send(res,{updated:true});
});
