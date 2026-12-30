import {randomUUID} from 'node:crypto';
import {clearDomains} from './workflow.js';
import {config,production} from './config.js';
import {resetMaintenance} from './operations.js';
import {Router,type Request,type Response} from 'express';
import type {Model,PipelineStage} from 'mongoose';
import {z} from 'zod';
import {users,sessions,domains,domainVersions,enrollments,offerLetters,submissions,evaluations,reviews,siteReviews,tickets,payments,certificateDatePayments,examPayments,labPayments,portfolioPayments,examinations,certificates,examCertificates,labCertificates,certificatePerformance,portfolios,certificateVersions,settings,transaction} from './models.js';
import {legacySiteReview} from './review-workflow.js';
import {adminCommission} from './coordinator-commission.js';
import {adminActivity} from './admin-activity.js';
import {audit,candidateName,date,duplicate,ensure,escaped,key,noStore,notify,pagination,send,string} from './http.js';
import {decisions,stages,tracking} from './workflow.js';
import {adminCommunication} from './communication.js';
import {adminPayments} from './admin-payments.js';
import {adminPortfolios} from './admin-portfolios.js';
import {deleteUserAccount} from './account-deletion.js';
import {adminPromos} from './promos.js';
import {fetchTask,removeAsset,storeAsset,uploads,validateAsset} from './storage.js';
import {certificatePdf,examCertificatePdf,labCertificatePdf,servePdf} from './documents.js';
import {sameDate} from './certificate-edits.js';
import {queueMail} from './email.js';
import {adminSendMail} from './admin-send-mail.js';

import {adminCoordinators,rewardPaise} from './coordinators.js';
import {internshipProgress,progressStages,type ProgressStage} from './admin-internship-progress.js';
import {applicantCounts,examTakerCounts} from './participation.js';
import {adminMailRouting} from './mail-routing.js';

export const admin=Router();
admin.use('/coordinators',adminCoordinators);
admin.use('/coordinator-commission',adminCommission);
admin.use('/activity',adminActivity);
admin.use('/promos',adminPromos);
admin.use('/send-mail',adminSendMail);
admin.use('/settings/mail',adminMailRouting);
admin.use('/payments',adminPayments);
admin.use('/portfolios',adminPortfolios);
admin.use(decisions,adminCommunication);
function filters(req:Request, search:string[], statusKey='status', domainKey?:string, dateKey='createdAt'){
  const input=pagination.parse(req.query);
  const filter:Record<string,unknown>={};
  if(input.q)filter.$or=search.map(field=>({[field]:{$regex:escaped(input.q),$options:'i'}}));
  if(input.status)filter[statusKey]=input.status;
  if(input.domain&&domainKey)filter[domainKey]=input.domain;
  if(input.category)filter.category=input.category;
  if(input.from||input.to)filter[dateKey]={...(input.from?{$gte:input.from}:{}),...(input.to?{$lt:new Date(input.to.getTime()+86_400_000)}:{})};
  return {filter,sort:(input.sort==='oldest'?1:-1) as 1|-1,page:input.page,limit:20};
}
async function listing(req:Request,res:Response,model:Model<Record<string,any>>,opts:ReturnType<typeof filters>,populate?:(items:Record<string,any>[])=>Promise<unknown>){
  const {filter,sort,page,limit}=opts;
  const [items,total]=await Promise.all([model.find(filter).sort({createdAt:sort,_id:sort}).skip((page-1)*limit).limit(limit).lean(),model.countDocuments(filter)]);
  send(res,{items:populate?await populate(items):items,total,page,limit});
}
async function withEnrollment(rows:Record<string,any>[]):Promise<Record<string,any>[]>{
  const keys=rows.map(item=>item.enrollmentId);
  const mapping=new Map((await enrollments.find({_id:{$in:keys}}).select('domainName domainId studentInternshipId applicationDetails startDate endDate certificateStatus certificatePaymentStatus').lean()).map(item=>[String(item._id),item]));
  return rows.map(item=>({...item,enrollment:mapping.get(String(item.enrollmentId))}));
}
admin.get('/applications',async(req,res)=>{
  const {filter,sort,page,limit}=filters(req,['applicationDetails.fullName','applicationDetails.email','applicationDetails.mobileNumber','studentInternshipId','domainName','applicationDetails.college'],'applicationStatus','domainId','applicationDate');
  const progress=z.string().refine(value=>Object.hasOwn(progressStages,value),'Invalid internship progress').optional().parse(req.query.progress) as ProgressStage|undefined;
  if(filter.domainId)filter.domainId=new enrollments.base.Types.ObjectId(String(filter.domainId));
  const [result]=await enrollments.aggregate<{items:Record<string,any>[];counts:{_id:ProgressStage;count:number;students:number}[]}>([
    {$match:filter},{$set:{progress:internshipProgress()}},{$facet:{
      items:[...(progress?[{$match:{progress}}]:[]),{$sort:{createdAt:sort,_id:sort}},{$skip:(page-1)*limit},{$limit:limit}],
      counts:[
        {$group:{_id:{progress:'$progress',user:{$ifNull:['$userId','$_id']}},count:{$sum:1}}},
        {$group:{_id:'$_id.progress',count:{$sum:'$count'},students:{$sum:1}}},
      ],
    }},
  ]);
  const counts=result.counts;
  const total=progress?(counts.find(row=>row._id===progress)?.count??0):counts.reduce((sum,row)=>sum+row.count,0);
  const progressOptions=Object.entries(progressStages).map(([key,label])=>{
    const stage=counts.find(row=>row._id===key);
    return {key,label,count:stage?.count??0,students:stage?.students??0};
  });
  send(res,{items:result.items.map(row=>({...row,progressLabel:progressStages[row.progress as ProgressStage]})),total,page,limit,progressOptions});
});
admin.get('/applications/:id',async(req,res)=>{
  const [row]=await enrollments.aggregate([{$match:{_id:new enrollments.base.Types.ObjectId(key(req))}},{$set:{progress:internshipProgress()}}]);
  ensure(row,404,'Application not found');send(res,{...row,progressLabel:progressStages[row.progress as ProgressStage]});
});
admin.get('/submissions',async(req,res)=>{
  const opts=filters(req,['certificateName']);
  const input=pagination.parse(req.query);
  if(input.q||input.domain){
    const expression=new RegExp(escaped(input.q),'i');
    const match:Record<string,unknown>={...opts.filter};
    delete match.$or;
    const pipeline=[
      {$match:match},
      {$lookup:{from:'internship_enrollments',localField:'enrollmentId',foreignField:'_id',as:'enrollment'}},
      {$unwind:'$enrollment'},
      {$match:{...(input.domain?{'enrollment.domainId':new enrollments.base.Types.ObjectId(input.domain)}:{}),
        ...(input.q?{$or:[{certificateName:expression},{'enrollment.applicationDetails.fullName':expression},{'enrollment.studentInternshipId':expression},{'enrollment.domainName':expression}]}:{})}},
      {$facet:{items:[{$sort:{createdAt:opts.sort,_id:opts.sort}},{$skip:(opts.page-1)*opts.limit},{$limit:opts.limit}],count:[{$count:'total'}]}},
    ];
    const [result]=await submissions.aggregate(pipeline as import('mongoose').PipelineStage[]);
    return send(res,{items:result.items,total:result.count[0]?.total??0,page:opts.page,limit:opts.limit});
  }
  return listing(req,res,submissions,opts,withEnrollment);
});
admin.get('/submissions/:id',async(req,res)=>{
  const entry=await submissions.findById(key(req)).lean();ensure(entry,404,'Submission not found');
  const [row,history,evaluation]=await Promise.all([enrollments.findById(entry.enrollmentId).lean(),submissions.find({enrollmentId:entry.enrollmentId}).sort({submissionVersion:-1}).lean(),evaluations.findOne({submissionId:entry._id}).lean()]);
  send(res,{...entry,enrollment:row,history,evaluation});
});
const domainInput=z.object({
  domainName:string(2,100),domainCode:string(2,8).regex(/^[A-Z0-9]+$/),category:string(2,80),description:string(10,2500),
  totalTasks:z.coerce.number().int().min(3).max(20),
  minimumRequiredTasks:z.coerce.number().int().min(3).max(20),status:z.enum(['active','inactive','archived']),
}).strict().superRefine((value,ctx)=>{
  if(value.minimumRequiredTasks>value.totalTasks) ctx.addIssue({code:'custom',path:['minimumRequiredTasks'],message:'Minimum tasks cannot exceed the total'});
});
admin.get('/domains',async(req,res)=>{
  const {filter,sort,page,limit}=filters(req,['domainName','domainCode','category']);
  const [items,total]=await Promise.all([
    domains.aggregate([
      {$match:filter},...applicantCounts(),
      {$sort:req.query.sort?{createdAt:sort,_id:sort}:{applicantCount:-1,domainName:1,_id:1}},
      {$skip:(page-1)*limit},{$limit:limit},{$unset:'taskPdfPublicId'},
    ]),
    domains.countDocuments(filter),
  ]);
  send(res,{items,total,page,limit});
});
admin.get('/domain-options',async(_req,res)=>send(res,await domains.find().select('domainName domainCode').sort({domainName:1}).lean()));
admin.get('/domains/:id',async(req,res)=>{
  const entry=await domains.findById(key(req)).lean();ensure(entry,404,'Domain not found');
  send(res,{...entry,versions:await domainVersions.find({domainId:entry._id}).sort({version:-1}).lean()});
});
admin.get('/domains/:id/tasks',async(req,res)=>{
  const entry=await domains.findById(key(req)).select('version currentVersion +taskPdfPublicId').lean();
  ensure(entry,404,'Domain not found');
  const current=await domainVersions.findOne({
    domainId:entry._id,...(entry.currentVersion?{_id:entry.currentVersion}:{version:entry.version}),
  }).select('version +taskPdfPublicId').lean();
  const asset=current?.taskPdfPublicId??entry.taskPdfPublicId;
  ensure(asset,404,'This domain has no current task PDF');
  servePdf(req,res,await fetchTask(asset),'DInterns-Tasks-v'+(current?.version??entry.version));
});
async function saveDomain(req:Request,res:Response){
  const id=req.params.id?key(req):null;
  const existing=id?await domains.findById(id).select('+taskPdfPublicId').lean():null;
  ensure(!id||existing,404,'Internship domain not found');
  const input=domainInput.parse(req.body);
  const files=req.files as Record<string,Express.Multer.File[]>|undefined;
  const image=files?.image?.[0],tasks=files?.tasks?.[0];
  ensure(id||(image&&tasks),400,'Upload an image and task PDF');
  if(image)validateAsset(image,false);
  if(tasks)validateAsset(tasks,true);
  const assets:{id:string;pdf:boolean}[]=[];
  try{
    const media:Record<string,unknown>={};
    const [imageUpload,taskUpload]=await Promise.allSettled([
      image?storeAsset(image,false):undefined,
      tasks?storeAsset(tasks,true):undefined,
    ]);
    if(imageUpload.status==='fulfilled'&&imageUpload.value){
      const uploaded=imageUpload.value;
      assets.push({id:uploaded.id,pdf:false});
      Object.assign(media,{imagePublicId:uploaded.id,imageUrl:uploaded.url});
    }
    if(taskUpload.status==='fulfilled'&&taskUpload.value){
      const uploaded=taskUpload.value;
      assets.push({id:uploaded.id,pdf:true});
      media.taskPdfPublicId=uploaded.id;
    }
    if(taskUpload.status==='rejected') throw taskUpload.reason;
    if(imageUpload.status==='rejected') throw imageUpload.reason;
    const row=await transaction(async()=>{
      const fields={...input,...media,durationMonths:1};
      const entry=id?await domains.findOneAndUpdate({_id:id,version:existing?.version,status:existing?.status},{$set:fields,$inc:{version:1}},{new:true}).select('+taskPdfPublicId')
        :await domains.create({...fields,version:1,createdBy:req.account._id});
      ensure(entry,409,'This domain changed. Refresh and retry');
      const version=await domainVersions.create({
        domainId:entry._id,version:entry.version,domainName:entry.domainName,domainCode:entry.domainCode,imageUrl:entry.imageUrl,
        durationMonths:entry.durationMonths,totalTasks:entry.totalTasks,minimumRequiredTasks:entry.minimumRequiredTasks,taskPdfPublicId:entry.taskPdfPublicId,
      });
      await domains.updateOne({_id:entry._id},{$set:{currentVersion:version._id}});
      await audit(req.account._id,id?'domain.update':'domain.create',entry._id,{version:entry.version});
      return await domains.findById(entry._id).lean();
    });
    clearDomains();
    send(res,row,id?200:201);
  }catch(error){
    const uncertain=typeof (error as {hasErrorLabel?:unknown})?.hasErrorLabel==='function'&&(error as {hasErrorLabel:(label:string)=>boolean}).hasErrorLabel('UnknownTransactionCommitResult');
    if(!uncertain) await Promise.allSettled(assets.map(asset=>removeAsset(asset.id,asset.pdf)));
    if(duplicate(error,'domainCode'))ensure(false,409,'This domain code is already taken');
    throw error;
  }
}
admin.post('/domains',uploads,saveDomain);
admin.patch('/domains/:id',uploads,saveDomain);
admin.patch('/domains/:id/status',async(req,res)=>{
  const {status}=z.object({status:z.enum(['active','inactive','archived'])}).strict().parse(req.body);
  await transaction(async()=>{
    const row=await domains.findByIdAndUpdate(key(req),{$set:{status}});
    ensure(row,404,'Domain not found');
    await audit(req.account._id,'domain.status',row._id,{status});
  });
  clearDomains();
  send(res,{status});
});
admin.delete('/domains/:id',async(req,res)=>{
  await transaction(async()=>{
    const row=await domains.findById(key(req));
    ensure(row,404,'Domain not found');
    if(req.query.permanent==='1'){
      ensure(row.status==='archived'&&!await enrollments.exists({domainId:row._id}),409,'Only archived domains without enrollments can be deleted');
      await domains.deleteOne({_id:row._id});
      await domainVersions.deleteMany({domainId:row._id});
      await audit(req.account._id,'domain.delete',row._id);
    }else{
      await domains.updateOne({_id:row._id},{$set:{status:'archived'}});
      await audit(req.account._id,'domain.archive',row._id);
    }
  });
  clearDomains();
  send(res,{status:req.query.permanent==='1'?'deleted':'archived'});
});
async function userCounts(rows:Record<string,any>[]){
  const stats=await enrollments.aggregate([
    {$match:{userId:{$in:rows.map(row=>row._id)}}},
    {$group:{_id:'$userId',applied:{$sum:1},completed:{$sum:{$cond:[{$eq:['$internshipStatus',stages.complete]},1,0]}}}},
  ]);
  const lookup=new Map(stats.map(row=>[String(row._id),row]));
  return rows.map(row=>({...row,stats:lookup.get(String(row._id))??{applied:0,completed:0}}));
}
admin.get('/users',(req,res)=>{
  const options=filters(req,['fullName','email','mobileNumber'],'accountStatus');
  options.filter.employeeRemovedAt=null;
  return listing(req,res,users,options,userCounts);
});
admin.delete('/users/:id',deleteUserAccount);
admin.get('/users/:id',async(req,res)=>{
  const user=await users.findById(key(req)).lean();ensure(user,404,'Account not found');
  const [applications,transactions,issued]=await Promise.all([
    enrollments.find({userId:user._id}).sort({createdAt:-1}).limit(20).lean(),
    payments.find({userId:user._id}).sort({createdAt:-1}).limit(20).lean(),
    certificates.find({userId:user._id}).sort({createdAt:-1}).limit(20).lean(),
  ]);
  send(res,{...user,applications,transactions,issued});
});
admin.patch('/users/:id/status',async(req,res)=>{
  const {accountStatus}=z.object({accountStatus:z.enum(['active','suspended'])}).strict().parse(req.body);
  await transaction(async()=>{
    const target=await users.findOneAndUpdate({_id:key(req),role:{$in:['student','coordinator','employee']},employeeRemovedAt:null},{$set:{accountStatus},$inc:{sessionVersion:1}});
    ensure(target,404,'Account not found');
    await sessions.deleteMany({userId:target._id});
    await audit(req.account._id,'user.'+accountStatus,target._id);
  });
  send(res,{accountStatus});
});
admin.get('/reviews',async(req,res)=>{
  const kind=z.enum(['','site','program']).default('').parse(req.query.kind);
  const {filter,sort,page,limit}=filters(req,['displayName','domainName','text'],'moderation');
  const source=kind==='program'?reviews:siteReviews;
  const pipeline:PipelineStage[]=kind==='program'?[
    {$match:{...filter,kind:'program'}},
  ]:[
    {$match:filter},{$set:{kind:'site'}},
    {$unionWith:{coll:reviews.collection.name,pipeline:[
      {$match:kind==='site'?{...filter,...legacySiteReview}:filter},
      {$set:{kind:{$ifNull:['$kind','site']}}},
    ]}},
  ];
  pipeline.push({$facet:{items:[{$sort:{createdAt:sort,_id:sort}},{$skip:(page-1)*limit},{$limit:limit}],count:[{$count:'total'}]}});
  const [result]=await source.aggregate(pipeline);
  send(res,{items:result.items,total:result.count[0]?.total??0,page,limit});
});
admin.patch('/reviews/:id/moderation',async(req,res)=>{
  const input=z.union([
    z.object({moderation:z.enum(['approved','hidden','removed'])}).strict(),
    z.object({moderation:z.literal('anonymous'),excerpt:string(5,2000),checked:z.literal(true)}).strict(),
  ]).parse(req.body);
  const moderation=input.moderation==='anonymous'?'approved':input.moderation;
  await transaction(async()=>{
    const id=key(req);
    const program=await reviews.findById(id);
    const row=program??await siteReviews.findById(id);
    ensure(row,404,'Review not found');
    const named=row.consent===true||(row.adminManaged===true&&row.consent===undefined);
    if(input.moderation==='anonymous'){
      ensure(!named,409,'This option is for earlier private reviews only');
      const {excerpt}=input;
      ensure(row.text?.includes(excerpt),400,'Use an exact excerpt from the original review');
      const names=String(row.displayName??'').toLowerCase().split(/\s+/).filter(part=>part.length>2);
      const words=excerpt.toLowerCase().split(/[^\p{L}\p{M}]+/u);
      ensure(!/@|https?:|www\.|\w+\.[a-z]{2,}\b|(?:\d[ .()+-]*){6}/i.test(excerpt)&&!names.some(name=>words.includes(name)),
        400,'Remove names, links and contact details from the excerpt');
      row.anonymousText=excerpt;
      row.anonymousId=randomUUID();
    }else{
      ensure(moderation!=='approved'||named,409,'This review can only be published anonymously');
      row.anonymousText=undefined;
      row.anonymousId=undefined;
    }
    row.moderation=moderation;
    await row.save();
    await audit(req.account._id,'review.moderation',row._id,{moderation:input.moderation});
  });
  send(res,{moderation});
});
admin.get('/support/tickets',(req,res)=>listing(req,res,tickets,filters(req,['studentName','ticketId','subject'])));
const certificateKinds=['internship','skill','lab'] as const;
type CertificateKind=typeof certificateKinds[number];
const certificateSources={internship:certificates,skill:examCertificates,lab:labCertificates};
const paymentSources={internship:payments,skill:examPayments,lab:labPayments};
admin.get('/certificates',async(req,res)=>{
  const kind=z.enum(['',...certificateKinds]).default('').parse(req.query.kind);
  const {filter,sort,page,limit}=filters(req,['candidateName','certificateId','domainName','examName'],'status',undefined,'issueDate');
  function source(type:CertificateKind):Array<PipelineStage.Match|PipelineStage.Lookup|PipelineStage.Set|PipelineStage.Project>{
    const skill=type==='skill';
    return [
      {$match:filter},
      {$lookup:{from:paymentSources[type].collection.name,localField:'paymentId',foreignField:'_id',
        pipeline:[{$project:{status:1,testMode:1}}],as:'payment'}},
      {$set:{payment:{$first:'$payment'}}},
      {$project:{
        kind:{$literal:type},candidateName:1,certificateId:1,issueDate:1,status:1,createdAt:1,
        programName:skill?'$examName':'$domainName',performance:1,documentVersion:1,
        paymentStatus:'$payment.status',testMode:{$ifNull:['$testMode','$payment.testMode',false]},
      }},
    ];
  }
  const collection=certificateSources[kind||'internship'];
  const pipeline:PipelineStage[]=[...source(kind||'internship')];
  if(!kind)for(const type of ['skill','lab'] as const)pipeline.push({$unionWith:{coll:certificateSources[type].collection.name,pipeline:source(type)}});
  pipeline.push({$facet:{
    items:[{$sort:{issueDate:sort,createdAt:sort,_id:sort}},{$skip:(page-1)*limit},{$limit:limit}],
    count:[{$count:'total'}],
  }});
  const [result]=await collection.aggregate<{items:Record<string,unknown>[];count:{total:number}[]}>(pipeline);
  send(res,{items:result.items,total:result.count[0]?.total??0,page,limit});
});

async function findAdminCertificate(id:string,issuedOnly=false){
  const filter={_id:id,...(issuedOnly?{status:'issued'}:{})};
  const internship=await certificates.findOne(filter).lean();
  if(internship)return {kind:'internship' as const,row:internship};
  const exam=await examCertificates.findOne(filter).lean();
  if(exam)return {kind:'skill' as const,row:exam};
  const lab=await labCertificates.findOne(filter).lean();
  if(lab)return {kind:'lab' as const,row:lab};
  return null;
}

admin.get('/certificates/:id',async(req,res)=>{
  const certificate=await findAdminCertificate(key(req));ensure(certificate,404,'Certificate not found');
  const {kind,row}=certificate;
  const [owner,payment]=await Promise.all([
    users.findById(row.userId).select('fullName email').lean(),
    paymentSources[kind].findById(row.paymentId).select('status testMode').lean(),
  ]);
  const details={...row,kind,owner,paymentStatus:payment?.status,testMode:row.testMode??payment?.testMode??false};
  if(kind!=='internship')return send(res,{...details,programName:kind==='skill'?row.examName:row.domainName});
  const [enrollment,history,offer]=await Promise.all([
    enrollments.findById(row.enrollmentId).select('durationMonths studentInternshipId').lean(),
    certificateVersions.find({enrollmentId:row.enrollmentId}).sort({documentVersion:-1}).lean(),
    offerLetters.findOne({enrollmentId:row.enrollmentId}).select('issueDate').lean(),
  ]);
  send(res,{...details,offerIssueDate:offer?.issueDate,programName:row.domainName,studentInternshipId:enrollment?.studentInternshipId,oneMonth:enrollment?.durationMonths===1,history});
});
admin.get('/certificates/:id/pdf',async(req,res)=>{
  ensure(req.get('X-DInterns')==='web',403,'Open the preview from the dashboard');
  const certificate=await findAdminCertificate(key(req),true);ensure(certificate,404,'Active certificate not found');
  const {kind,row}=certificate;
  const skill=kind==='skill';
  const pdf=await (kind==='lab'?labCertificatePdf({name:row.candidateName,domain:row.domainName,issuedAt:row.issueDate,
    durationMinutes:row.durationMinutes,certificateId:row.certificateId}):skill?examCertificatePdf(row):certificatePdf(row));
  ensure(await certificateSources[kind].exists({_id:row._id,status:'issued',updatedAt:row.updatedAt}),409,'The certificate changed. Refresh and try again');
  await audit(req.account._id,'certificate.preview',row._id);
  servePdf(req,res,pdf,kind==='lab'?'DInterns-Virtual-Lab-Verified-Certificate':skill?'DInterns-Examination-Certificate':'DInterns-Certificate');
});
admin.post('/certificates/:id/revoke',async(req,res)=>{
  const {reason}=z.object({reason:string(3,2000)}).strict().parse(req.body);
  await transaction(async()=>{
    const fields={status:'revoked',revokedAt:new Date(),revocationReason:reason};
    const row=await certificates.findOneAndUpdate({_id:key(req),status:'issued'},{$set:fields});
    ensure(row,409,'Certificate is unavailable or already revoked');
    await certificateVersions.updateOne({enrollmentId:row.enrollmentId,documentVersion:row.documentVersion},{$set:fields});
    await enrollments.updateOne({_id:row.enrollmentId},{$set:{certificateStatus:'revoked'}});
    await notify(row.userId,'Certificate revoked',reason,tracking(row.enrollmentId));
    await audit(req.account._id,'certificate.revoke',row._id,{reason});
  });
  send(res,{status:'revoked'});
});
admin.post('/certificates/:id/reissue',async(req,res)=>{
  ensure(req.account.role==='admin',403,'Only administrators can reissue certificates');
  const id=key(req);
  const found=await findAdminCertificate(id);
  ensure(found,404,'Certificate not found');
  const {kind}=found;
  if(kind!=='internship'){
    const common={candidateName,issueDate:date,reason:string(3,2000),updatedAt:z.iso.datetime().transform(value=>new Date(value))};
    const title=string(2,100).regex(/^[^\r\n]+$/);
    const input=kind==='skill'
      ?z.object({...common,examName:title,completedAt:date}).strict().parse(req.body)
      :z.object({...common,domainName:title,durationMinutes:z.number().int().positive().max(525600)}).strict().parse(req.body);
    await transaction(async()=>{
      const row=await certificateSources[kind].findOne({_id:id,status:'issued',updatedAt:input.updatedAt}).lean();
      ensure(row,409,'Certificate unavailable or changed. Refresh and try again.');
      ensure(await paymentSources[kind].exists({_id:row.paymentId,userId:row.userId,status:'paid'}),409,'A verified payment is required');
      const changes='examName' in input?{examName:input.examName,completedAt:input.completedAt}:
        {domainName:input.domainName,durationMinutes:input.durationMinutes,hours:input.durationMinutes/60};
      const fields={candidateName:input.candidateName,issueDate:input.issueDate,...changes};
      const result=await certificateSources[kind].updateOne({_id:id,status:'issued',updatedAt:input.updatedAt},{$set:fields});
      ensure(result.matchedCount,409,'Certificate changed. Refresh and try again.');
      await audit(req.account._id,'certificate.reissue',row._id,{kind,reason:input.reason,fields:Object.keys(fields)});
      await notify(row.userId,'Certificate reissued','Your corrected certificate is available.','/student/overview#my-certificates');
      await queueMail(row.userId,'certificates','Your corrected DInterns certificate is ready',{lines:['Your revised certificate is available.','Certificate ID: '+row.certificateId],href:'/student/overview#my-certificates',action:'View certificates'});
    });
    return send(res,{status:'issued'});
  }
  const input=z.object({candidateName,domainName:string(2,100).regex(/^[^\r\n]+$/).optional(),reason:string(3,2000),
    startDate:date.optional(),endDate:date.optional(),issueDate:date.optional(),offerIssueDate:date.optional(),
    recommendationIssueDate:date.optional(),performance:z.enum(certificatePerformance).optional(),updatedAt:z.iso.datetime().optional(),documentVersion:z.number().int().positive().optional(),
  }).strict().parse(req.body);
  await transaction(async()=>{
    const row=await certificates.findById(key(req));ensure(row,404,'Certificate not found');
    ensure(!input.updatedAt||row.updatedAt.toISOString()===input.updatedAt,409,'Certificate changed. Refresh and try again.');
    ensure(input.documentVersion===undefined||input.documentVersion===row.documentVersion,409,'The certificate changed. Refresh and try again.');
    ensure(await payments.exists({_id:row.paymentId,status:'paid'}),409,'A paid enrollment is required to reissue a certificate');
    const enrollment=await enrollments.findById(row.enrollmentId).select('durationMonths latestSubmissionId');
    ensure(enrollment,409,'The internship associated with this certificate was not found');
    const startDate=input.startDate??row.startDate,endDate=input.endDate??row.endDate;
    ensure(endDate>startDate,400,'The end date must follow the start date');
    const datesChanged=!sameDate(startDate,row.startDate)||!sameDate(endDate,row.endDate);
    const issueDate=input.issueDate??row.issueDate;
    const recommendationIssueDate=input.recommendationIssueDate??input.issueDate??row.recommendationIssueDate??issueDate;
    const evaluation=row.performance||!enrollment.latestSubmissionId?null:await submissions.findOne({_id:enrollment.latestSubmissionId,status:'approved'}).select('performance');
    const fields={candidateName:input.candidateName,domainName:input.domainName??row.domainName,issueDate,recommendationIssueDate,
      startDate,endDate,documentVersion:row.documentVersion+1,status:'issued',correctionReason:input.reason,performance:input.performance??row.performance??evaluation?.performance};
    const {_id,createdAt,updatedAt,revokedAt,revocationReason,studentNameEditedAt,...base}=row.toObject();
    const changed=await certificates.updateOne({_id,documentVersion:row.documentVersion},{$set:fields,$unset:{revokedAt:1,revocationReason:1}});
    ensure(changed.modifiedCount,409,'The certificate changed. Refresh and try again.');
    await certificateVersions.updateOne({enrollmentId:row.enrollmentId,documentVersion:row.documentVersion,status:'issued'},{$set:{status:'superseded'}});
    await certificateVersions.create({...base,...fields,reissuedBy:req.account._id});
    await offerLetters.updateOne({enrollmentId:row.enrollmentId},{$set:{
      candidateName:fields.candidateName,domainName:fields.domainName,startDate,endDate,...(input.offerIssueDate||datesChanged?{issueDate:input.offerIssueDate??startDate}:{}),
    }});
    await enrollments.updateOne({_id:row.enrollmentId},{$set:{certificateStatus:'issued',...(input.offerIssueDate?{offerLetterIssuedAt:input.offerIssueDate}:{})}});
    await notify(row.userId,'Certificate reissued','Your corrected certificate is available.',tracking(row.enrollmentId));
    await queueMail(row.userId,'certificates','Your corrected DInterns certificate is ready',{lines:['Your revised '+fields.domainName+' certificate is available.','Certificate ID: '+row.certificateId],href:tracking(row.enrollmentId),action:'View Internship Documents'});
    await audit(req.account._id,'certificate.reissue',row._id,{version:fields.documentVersion,reason:input.reason});
  });
  send(res,{status:'issued'});
});
const countField=z.number().int().min(0).max(999999999);
const siteDisplay=z.object({live:z.boolean(),students:countField,internships:countField,exams:countField,labs:countField,portfolios:countField}).strict();
const initialCounts={live:production||config.FRONTEND_URL==='https://dinterns.online'||process.env.RENDER_EXTERNAL_HOSTNAME==='dinterns-backend.onrender.com',students:22000,internships:20000,exams:7000,labs:6000,portfolios:11000};
admin.get('/settings',async(_req,res)=>{
  const row=await settings.findOne({key:'main'}).lean();
  send(res,{...row,siteDisplay:row?.siteDisplay??initialCounts});
});
admin.patch('/settings/site-display',async(req,res)=>{
  ensure(req.account.role==='admin',403,'Administrator access required');
  const input=siteDisplay.parse(req.body);
  await transaction(async()=>{
    await settings.updateOne({key:'main'},{$set:{siteDisplay:input}},{upsert:true});
    await audit(req.account._id,'platform.site_display','main',input);
  });
  publicCounts=undefined;
  noStore(res);
  send(res,input);
});
admin.patch('/settings/virtual-labs-maintenance',async(req,res)=>{
  const input=z.object({enabled:z.boolean()}).strict().parse(req.body);
  await transaction(async()=>{
    await settings.updateOne({key:'main'},{$set:{virtualLabsMaintenance:input.enabled}},{upsert:true});
    await audit(req.account._id,'platform.virtual_labs_maintenance','main',{enabled:input.enabled});
  });
  resetMaintenance();
  noStore(res);
  send(res,input);
});
admin.patch('/settings',async(req,res)=>{
  const input=z.object({signatory:string(3,100),
    siteVersion:z.string().trim().max(24).regex(/^(?:v?\d+(?:\.\d+){0,3}(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?)?$/i,'Enter a version such as 1.2.0 or leave blank for the default version').transform(value=>value.replace(/^v/i,'')).optional(),
    supportMailDays:z.number().int().min(1).max(3650).optional(),reviewTime:string(0,150).default(''),referralRewardPaise:rewardPaise.optional(),
    showPublicReviews:z.boolean().optional(),showProgramReviews:z.boolean().optional(),showReviewCount:z.boolean().optional()}).strict().parse(req.body);
  await transaction(async()=>{
    await settings.updateOne({key:'main'},{$set:input},{upsert:true});
    await audit(req.account._id,'platform.settings','main');
  });
  resetMaintenance();
  send(res,input);
});
function series(model:Model<Record<string,any>>,expression:unknown,format:string,filter:Record<string,unknown>={},limit=30){
  return model.aggregate([{$match:filter},{$group:{_id:{$dateToString:{date:expression,format,timezone:'Asia/Kolkata'}},value:{$sum:1}}},
    {$sort:{_id:-1}},{$limit:limit},{$sort:{_id:1}}]);
}

type DashboardMode='live'|'test';
const dashboardMode=z.enum(['live','test']).default('live');
const dashboardMonth=z.union([z.literal('all'),z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/,'Choose a valid reporting month')]).default('all');
const indiaOffset=330*60_000;
type DashboardRange={$gte:Date;$lt:Date};
function reportingRange(month:string):DashboardRange|undefined{
  if(month==='all')return;
  const [year,number]=month.split('-').map(Number);
  return {$gte:new Date(Date.UTC(year,number-1,1)-indiaOffset),$lt:new Date(Date.UTC(year,number,1)-indiaOffset)};
}
function inReportingMonth(range:DashboardRange|undefined,field:string,fallback?:string):Record<string,unknown>{
  if(!range)return {};
  if(!fallback)return {[field]:range};
  const date={$ifNull:['$'+field,'$'+fallback]};
  return {$expr:{$and:[{$gte:[date,range.$gte]},{$lt:[date,range.$lt]}]}};
}
const applicationDateExpression={$ifNull:['$applicationDate','$createdAt']};
const activeInternshipFilter=()=>({
  internshipStatus:{$in:[stages.rules,stages.active,stages.reviewing,stages.revision]},
  $or:[{internshipStatus:stages.reviewing},{deadlineAt:null},{deadlineAt:{$gt:new Date()}}],
});
const pendingSupportFilter={status:{$nin:['Resolved','Closed']}};
const dashboardCards={
  users:['Registered users','users'],
  domains:['Internship domains','domains'],
  'active-domains':['Active domains','domains'],
  applications:['Applications','applications'],
  'pending-applications':['Pending applications','applications'],
  'approved-applications':['Approved applications','applications'],
  'rejected-applications':['Rejected applications','applications'],
  'active-interns':['Active interns','applications'],
  'pending-submissions':['Pending submissions','submissions'],
  'completed-internships':['Completed internships','applications'],
  'certificates-issued':['Certificates issued','certificates'],
  'certificates-unlocked':['Certificates unlocked','payments'],
  'successful-payments':['Successful payments','payments'],
  revenue:['Payment revenue','payments'],
  support:['Pending support requests','support'],
  rating:['Average rating','reviews'],
} as const;
type DashboardCard=keyof typeof dashboardCards;
const canViewDashboardDetails=(req:Request,card:DashboardCard)=>req.account.role==='admin'||Boolean(req.account.employeePages?.includes(dashboardCards[card][1]));
type ChartRow={_id:string;value:number};
type MonthStages=Array<PipelineStage.Match|PipelineStage.Group|PipelineStage.Sort|PipelineStage.Limit>;
function dashboardDateSeries(dateField:string,sum:string|number,monthlySelection:boolean):MonthStages{
  const format=monthlySelection?'%Y-%m-%d':'%Y-%m';
  return [
    {$match:{[dateField]:{$type:'date'}}},
    {$group:{_id:{$dateToString:{date:'$'+dateField,format,timezone:'Asia/Kolkata'}},value:{$sum:sum}}},
    {$sort:{_id:-1}},{$limit:monthlySelection?31:30},{$sort:{_id:1}},
  ];
}
function dashboardPaymentRows(mode:DashboardMode,details=false,range?:DashboardRange):PipelineStage[]{
  const testMode=mode==='test'?true:{$ne:true};
  const netPaise={$max:[0,{$subtract:['$amountInPaise',{$ifNull:['$refundAmount',0]}]}]};
  function source(kind:string,status:string|string[],unlocksCertificate:boolean):Array<PipelineStage.Match|PipelineStage.Project>{
    return [
      {$match:{testMode,status:typeof status==='string'?status:{$in:status},...inReportingMonth(range,'verifiedAt','createdAt')}},
      {$project:{verifiedAt:range?{$ifNull:['$verifiedAt','$createdAt']}:1,netPaise,charged:{$cond:[{$gt:['$amountInPaise',0]},1,0]},unlocked:{$literal:unlocksCertificate?1:0},
        ...(details?{createdAt:1,userId:1,candidateName:1,status:1,amountInPaise:1,program:{$ifNull:['$domainName','$examName']},kind:{$literal:kind}}:{})}},
    ];
  }
  return [
    ...source('Internship certificate','paid',true),
    {$unionWith:{coll:examPayments.collection.name,pipeline:source('Skill exam certificate','paid',true)}},
    {$unionWith:{coll:certificateDatePayments.collection.name,pipeline:source('Certificate date correction',['paid','needs_review'],false)}},
    {$unionWith:{coll:labPayments.collection.name,pipeline:source('Virtual Lab Senior access','paid',false)}},
    {$unionWith:{coll:portfolioPayments.collection.name,pipeline:source('No Restriction portfolio',['paid','needs_review'],false)}},
  ];
}
function dashboardPayments(mode:DashboardMode,range?:DashboardRange){
  return payments.aggregate<{
    totals:{count:number;unlocked:number;paise:number}[];
    monthly:ChartRow[];
  }>([
    ...dashboardPaymentRows(mode,false,range),
    {$facet:{
      totals:[{$group:{_id:null,count:{$sum:'$charged'},unlocked:{$sum:'$unlocked'},paise:{$sum:'$netPaise'}}}],
      monthly:[{$match:{charged:1}},...dashboardDateSeries('verifiedAt','$netPaise',!!range)],
    }},
  ]);
}
function dashboardCertificateRows(mode:DashboardMode,details=false,range?:DashboardRange):PipelineStage[]{
  const testMode=mode==='test'?true:{$ne:true};
  const issuedAt={$ifNull:['$createdAt','$issueDate']};
  const issueMonth=inReportingMonth(range,'createdAt','issueDate');
  const project=(kind:string,program:string)=>({$project:{issuedAt,...(details?{
    certificateId:1,candidateName:1,program:'$'+program,kind:{$literal:kind},
  }:{})}});
  return [
    {$match:{status:'issued',...issueMonth}},
    {$lookup:{from:payments.collection.name,localField:'paymentId',foreignField:'_id',as:'payment'}},
    {$match:{'payment.testMode':testMode}},
    project('Internship','domainName'),
    {$unionWith:{coll:examCertificates.collection.name,pipeline:[{$match:{status:'issued',testMode,...issueMonth}},project('Skill exam','examName')]}},
  ];
}
// Coalesce expensive live totals across concurrent requests.
let publicCounts:Promise<z.infer<typeof siteDisplay>>|undefined;
let refreshAt=0;
export async function communityCounts(){
  const options=(await settings.findOne({key:'main'}).select('siteDisplay').lean())?.siteDisplay??initialCounts;
  if(!options.live)return options;
  if(!publicCounts||Date.now()>=refreshAt){
    refreshAt=Date.now()+60_000;
    const issued={status:'issued',testMode:{$ne:true}};
    publicCounts=Promise.all([
      users.countDocuments({role:{$in:['student','coordinator']},accountStatus:'active'}),
      enrollments.countDocuments({internshipStatus:stages.complete}),
      examCertificates.countDocuments(issued),
      labCertificates.countDocuments(issued),
      portfolios.countDocuments({}),
    ]).then(([students,internships,exams,labs,portfolios])=>({live:true,students,internships,exams,labs,portfolios}))
      .catch(error=>{publicCounts=undefined;throw error;});
  }
  return publicCounts;
}

function dashboardCertificates(mode:DashboardMode,range?:DashboardRange){
  return certificates.aggregate<{totals:{value:number}[];monthly:ChartRow[]}>([
    ...dashboardCertificateRows(mode,false,range),
    {$facet:{totals:[{$count:'value'}],monthly:dashboardDateSeries('issuedAt',1,!!range)}},
  ]);
}

admin.get('/dashboard',async(req,res)=>{
  const mode=dashboardMode.parse(req.query.paymentMode);
  const month=dashboardMonth.parse(req.query.month),range=reportingRange(month);
  const created=inReportingMonth(range,'createdAt');
  const applied=inReportingMonth(range,'applicationDate','createdAt');
  const completed=inReportingMonth(range,'completedAt','updatedAt');
  const admitted=inReportingMonth(range,'approvedAt','createdAt');
  const submitted=inReportingMonth(range,'submittedAt','createdAt');
  const format=range?'%Y-%m-%d':'%Y-%m';
  const [registered,allDomains,activeDomains,allApplications,pendingApplications,approvedApplications,rejectedApplications,activeInterns,pendingSubmissions,completedInternships,pendingSupport,ratings,
    registrations,applications,monthlyUsers,dailyApplications,activeSeries,popularity,examPopularity,approval,paymentSummary,certificateSummary]=await Promise.all([
    users.countDocuments(created),domains.countDocuments(created),domains.countDocuments({status:'active',...created}),enrollments.countDocuments(applied),
    enrollments.countDocuments({applicationStatus:'pending',...applied}),enrollments.countDocuments({applicationStatus:'approved',...applied}),
    enrollments.countDocuments({applicationStatus:'rejected',...applied}),enrollments.countDocuments({...activeInternshipFilter(),...admitted}),
    submissions.countDocuments({status:'pending',...submitted}),enrollments.countDocuments({internshipStatus:stages.complete,...completed}),
    tickets.countDocuments({...pendingSupportFilter,...created}),reviews.aggregate([{$match:created},{$group:{_id:null,value:{$avg:'$rating'}}}]),
    series(users,'$createdAt','%Y-%m-%d',created,range?31:90),series(enrollments,applicationDateExpression,format,applied,range?31:30),
    range?null:series(users,'$createdAt',format),
    range?null:series(enrollments,applicationDateExpression,'%Y-%m-%d',{},90),
    series(enrollments,{$ifNull:['$approvedAt','$createdAt']},format,{...activeInternshipFilter(),...admitted},31),
    domains.aggregate([...applicantCounts(applied),{$match:{applicantCount:{$gt:0}}},{$sort:{applicantCount:-1,domainName:1,_id:1}},{$limit:12},
      {$project:{_id:'$domainCode',label:'$domainName',value:'$applicantCount'}}]),
    examinations.aggregate([{$match:{status:'published'}},...examTakerCounts(inReportingMonth(range,'submittedAt')),{$match:{examTakerCount:{$gt:0}}},{$sort:{examTakerCount:-1,name:1,_id:1}},{$limit:12},
      {$project:{_id:1,label:'$name',value:'$examTakerCount'}}]),
    enrollments.aggregate([{$match:applied},{$group:{_id:'$applicationStatus',value:{$sum:1}}}]),
    dashboardPayments(mode,range),dashboardCertificates(mode,range),
  ]);
  const [payment]=paymentSummary,[certificate]=certificateSummary;
  const totals=payment?.totals[0];
  const stats=[
    ['users',registered],['domains',allDomains],['active-domains',activeDomains],['applications',allApplications],
    ['pending-applications',pendingApplications],['approved-applications',approvedApplications],['rejected-applications',rejectedApplications],
    ['active-interns',activeInterns],['pending-submissions',pendingSubmissions],['completed-internships',completedInternships],
    ['certificates-issued',certificate?.totals[0]?.value??0],['certificates-unlocked',totals?.unlocked??0],
    ['successful-payments',totals?.count??0],['revenue',(totals?.paise??0)/100],
    ['support',pendingSupport],['rating',ratings[0]?.value??0],
  ] as const;
  send(res,{paymentMode:mode,month,trends:{users:monthlyUsers??registrations,applications:dailyApplications??applications,active:activeSeries},stats:stats.map(([id,value])=>({id,label:dashboardCards[id][0],value,canView:canViewDashboardDetails(req,id)})),charts:{
    'Daily registrations':registrations,[range?'Daily applications':'Monthly applications']:applications,
    'Domain popularity':popularity,'Exam popularity':examPopularity,'Application decisions':approval,
    'Certificates issued':certificate?.monthly??[],[range?'Daily revenue (₹)':'Monthly revenue (₹)']:(payment?.monthly??[]).map(row=>({...row,value:row.value/100})),
  }});
});

const recentLimit=10;
const recent=(model:Model<Record<string,any>>,filter:Record<string,unknown>,fields:string,sort='createdAt')=>
  model.find(filter).select(fields).sort({[sort]:-1,_id:-1}).limit(recentLimit).lean();
const applicationMetrics={
  applications:{},'pending-applications':{applicationStatus:'pending'},'approved-applications':{applicationStatus:'approved'},
  'rejected-applications':{applicationStatus:'rejected'},'completed-internships':{internshipStatus:stages.complete},
};
admin.get('/dashboard/:metric',async(req,res)=>{
  const metric=z.string().refine(value=>Object.hasOwn(dashboardCards,value),'Unknown overview metric').parse(req.params.metric) as DashboardCard;
  ensure(canViewDashboardDetails(req,metric),403,'You do not have permission to view these records');
  const mode=dashboardMode.parse(req.query.paymentMode);
  const range=reportingRange(dashboardMonth.parse(req.query.month));
  const created=inReportingMonth(range,'createdAt');
  const section=dashboardCards[metric][1];
  const rowLink=(id:unknown)=>'/admin/'+section+'?record='+id;
  const detail=(row:Record<string,any>,title:string,subtitle?:string,status?:string,date=row.createdAt,href=rowLink(row._id))=>
    ({id:row._id,title,subtitle,status,date,href});

  if(metric==='users'){
    const rows=await recent(users,created,'fullName email accountStatus createdAt');
    return send(res,rows.map(row=>detail(row,row.fullName,row.email,row.accountStatus)));
  }
  if(metric==='domains'||metric==='active-domains'){
    const rows=await recent(domains,{...created,...(metric==='active-domains'?{status:'active'}:{})},'domainName domainCode category status createdAt');
    return send(res,rows.map(row=>detail(row,row.domainName,[row.domainCode,row.category].filter(Boolean).join(' · '),row.status)));
  }
  if(section==='applications'){
    const filter=metric==='active-interns'?activeInternshipFilter():applicationMetrics[metric as keyof typeof applicationMetrics];
    const sort=metric==='active-interns'||(!range&&metric==='approved-applications')?'approvedAt':metric==='completed-internships'?'completedAt':'applicationDate';
    const fallback=metric==='completed-internships'?'updatedAt':'createdAt';
    const rows=await enrollments.aggregate([
      {$match:{...filter,...inReportingMonth(range,sort,fallback)}},
      {$set:{date:{$ifNull:['$'+sort,'$'+fallback]}}},{$sort:{date:-1,_id:-1}},{$limit:recentLimit},
      {$project:{domainName:1,studentInternshipId:1,'applicationDetails.fullName':1,progress:internshipProgress(),date:1}},
    ]);
    return send(res,rows.map(row=>detail(row,row.applicationDetails?.fullName??'Student',
      [row.domainName,row.studentInternshipId].filter(Boolean).join(' · '),progressStages[row.progress as ProgressStage],row.date)));
  }
  if(metric==='pending-submissions'){
    const rows=await recent(submissions,{status:'pending',...inReportingMonth(range,'submittedAt','createdAt')},'certificateName enrollmentId submittedAt createdAt','submittedAt');
    return send(res,(await withEnrollment(rows)).map(row=>detail(row,row.enrollment?.applicationDetails?.fullName??row.certificateName,
      row.enrollment?.domainName,'Awaiting review',row.submittedAt??row.createdAt)));
  }
  if(metric==='support'){
    const rows=await recent(tickets,{...pendingSupportFilter,...created},'subject ticketId studentName status createdAt');
    return send(res,rows.map(row=>detail(row,row.subject,[row.studentName,row.ticketId].filter(Boolean).join(' · '),row.status)));
  }
  if(metric==='rating'){
    const rows=await recent(reviews,{rating:{$type:'number'},...created},'displayName domainName rating moderation createdAt');
    return send(res,rows.map(row=>({...detail(row,row.displayName,row.domainName,row.moderation,row.createdAt,'/admin/reviews'),rating:row.rating})));
  }
  if(metric==='certificates-issued'){
    const rows=await certificates.aggregate([...dashboardCertificateRows(mode,true,range),{$sort:{issuedAt:-1,_id:-1}},{$limit:recentLimit}]);
    return send(res,rows.map(row=>detail(row,row.candidateName,[row.kind,row.program,row.certificateId].filter(Boolean).join(' · '),'Issued',row.issuedAt)));
  }
  const match=metric==='certificates-unlocked'?{unlocked:1}:{charged:1};
  const rows=await payments.aggregate([
    ...dashboardPaymentRows(mode,true,range),{$match:match},{$set:{date:{$ifNull:['$verifiedAt','$createdAt']}}},
    {$sort:{date:-1,_id:-1}},{$limit:recentLimit},
    {$lookup:{from:users.collection.name,localField:'userId',foreignField:'_id',pipeline:[{$project:{fullName:1}}],as:'payer'}},
  ]);
  send(res,rows.map(row=>({...detail(row,row.candidateName??row.payer[0]?.fullName??row.kind,
    [row.kind,row.program].filter(Boolean).join(' · '),row.status==='needs_review'?'Paid · needs review':row.status,row.date),
    amountInPaise:metric==='revenue'?row.netPaise:row.amountInPaise})));
});
