import {isDeepStrictEqual} from 'node:util';
import {Router} from 'express';
import mongoose,{type FilterQuery} from 'mongoose';
import {z} from 'zod';
import {config,paymentsConfigured} from './config.js';
import {paymentTestMode} from './coordinators.js';
import {audit,duplicate,ensure,key,noStore,oid,send} from './http.js';
import {indiaDay} from './internship-lifecycle.js';
import {labCertificates,transaction,labPayments,notifications,users} from './models.js';
import {apiRequest,apiRoutes,assignmentHandoff,files,labDefinition,labFee,labLevels,oldLabSeeds,parseApi,simulateRequest,slug,type LabFiles} from './lab-curriculum.js';
import {labStorage,requireVirtualLabsAvailable,virtualLabsUnderMaintenance,type LabAttempt,type LabStudent,type LabSubmission} from './lab-storage.js';
import {labCertificatePdf,servePdf} from './documents.js';
import {previousAndroidLab} from './lab-native-curriculum.js';
import {runLabProgram} from './lab-runner.js';
import {pythonLabFrame} from './lab-python-frame.js';
import {attemptAwardMinutes,labDurationMinutes,labDurationFields,resolveLabAwardMinutes,syncLabCertificate} from './lab-certificates.js';

export const labCatalogue=Router(),studentLabs=Router(),adminLabs=Router(),labPreview=Router(),labTools=Router();
const studentPath=(id:string)=>({_id:id});
const objectId=(id:string)=>new mongoose.Types.ObjectId(id);
const labStudentFilters=z.object({page:z.coerce.number().int().min(1).max(10_000).default(1),
  level:z.enum(['0','1','2']).optional()}).strict();

labCatalogue.get('/status',async(_req,res)=>{
  noStore(res);
  send(res,{maintenance:await virtualLabsUnderMaintenance()});
});
labCatalogue.get('/',async(_req,res)=>{
  const {definitions}=await labStorage();
  const labs=await definitions.find({published:true}).sort({createdAt:1,_id:1}).lean();
  send(res,labs.map(row=>{
    const {slug,title,summary,workspace,toolchain,tasks}=labDefinition.parse(row.definition);
    return {slug,title,summary,workspace,toolchain,minutes:labDurationMinutes({tasks})};
  }));
});

async function seniorPaid(studentId:mongoose.Types.ObjectId,attemptId:mongoose.Types.ObjectId){
  return Boolean(await labPayments.exists({userId:studentId,labAttemptId:attemptId,status:'paid',testMode:paymentTestMode()}));
}
async function studentAwards(row:LabStudent|null){
  if(!row)return [];
  const {active}=row;
  const matchesActive=(award:LabStudent['awards'][number])=>String(award.attemptId)===String(active?._id);
  const legacyTitles=row.awards.filter(award=>!award.slug&&!matchesActive(award)).map(award=>award.domain);
  const legacySlugs=new Map<string,string|undefined>();
  if(legacyTitles.length){
    const {definitions}=await labStorage();
    const matches=await definitions.find({'definition.title':{$in:legacyTitles}}).select('slug definition.title').lean();
    for(const match of matches){
      const title=match.definition.title;
      legacySlugs.set(title,legacySlugs.has(title)?undefined:match.slug??undefined);
    }
  }
  return Promise.all(row.awards.map(async award=>{
    const slug=award.slug??(matchesActive(award)?active?.definition.slug:legacySlugs.get(award.domain));
    const minutes=await resolveLabAwardMinutes(award,active);
    if(award.level!=='senior')return {...award,slug,level:'junior',...labDurationFields(minutes)};
    const certificate=await syncLabCertificate(row._id,award,minutes);
    return {...award,name:certificate?.candidateName??award.name,domain:certificate?.domainName??award.domain,issuedAt:certificate?.issueDate??award.issuedAt,slug,...labDurationFields(certificate?.durationMinutes??minutes),certificateId:certificate?.status==='issued'?certificate.certificateId:undefined};
  }));
}
async function studentView(row:LabStudent|null){
  const active=row?.active;
  const awards=await studentAwards(row);
  if(!active)return {active:null,awards,fee:labFee,paymentsConfigured};
  const {definition,submissions,checkoutLease,previousWorkspace,...progress}=active;
  const payment=active.level===2?await labPayments.findOne({userId:row._id,labAttemptId:active._id,testMode:paymentTestMode()}).select('status amountInPaise originalAmountInPaise promoCode').lean():null;
  const locked=active.level===2&&payment?.status!=='paid';
  const task=definition.tasks[active.level];
  const browserChecks=definition.intro!==previousAndroidLab.intro&&['python','c','cpp','java','kotlin'].includes(definition.toolchain??'')&&!config.LAB_RUNNER_ENABLED?
    task.checks.flatMap(check=>check.kind==='program'&&check.expected!==undefined?
      [{label:check.label,stdin:check.stdin,expected:check.expected}]:[]):undefined;
  const visibleSubmissions=Object.entries(submissions).flatMap(([level,entry])=>entry?
    [{level:Number(level),status:entry.status,feedback:entry.feedback,checks:entry.checks,submittedAt:entry.submittedAt}]:[]);
  return {revision:row.revision,awards,fee:labFee,paymentsConfigured,active:{...progress,
    draft:locked?null:progress.draft,slug:definition.slug,title:definition.title,summary:definition.summary,manager:definition.manager,intro:definition.intro,
    workspace:definition.workspace,toolchain:definition.toolchain,runnerEnabled:config.LAB_RUNNER_ENABLED||definition.toolchain==='design',levels:definition.tasks.map((item,index)=>({name:labLevels[index],minutes:item.minutes})),
    task:locked?null:{title:task.title,brief:task.brief,handoff:assignmentHandoff(definition,active.level),steps:task.steps,manualReview:task.manualReview,
      sampleInput:task.checks.find(check=>check.kind==='program')?.stdin,browserChecks},submissions:visibleSubmissions,locked,payment,
  }};
}

async function loadStudent(id:string){
  const {definitions,students}=await labStorage();
  const row=await students.findById(id).lean<LabStudent|null>();
  const active=row?.active;
  if(!row||!active)return row;
  if(active.finished){
    if(row.awards.some(award=>award.level==='senior'&&String(award.attemptId)===String(active._id)))return row;
    const junior=row.awards.find(award=>String(award.attemptId)===String(active._id));
    const name=junior?.name??(await users.findById(id).select('fullName').lean())?.fullName;
    if(!name)return row;
    const award={attemptId:active._id,name,domain:active.definition.title,slug:active.definition.slug,level:'senior',durationMinutes:labDurationMinutes(active.definition),issuedAt:row.updatedAt??new Date()};
    return await students.findOneAndUpdate({_id:row._id,revision:row.revision},{$push:{awards:award},$inc:{revision:1}},{new:true}).lean<LabStudent|null>()
      ??await students.findById(id).lean<LabStudent|null>();
  }
  if(active.definition.toolchain||active.submissions[active.level]?.status==='pending'||active.checkoutLease)return row;
  const old=oldLabSeeds.find(seed=>seed.slug===active.definition.slug&&seed.intro===active.definition.intro);
  if(!old)return row;
  const current=await definitions.findOne({slug:old.slug}).select('definition').lean();
  if(!current?.definition.toolchain)return row;
  const definition=labDefinition.parse(current.definition);
  const upgraded=await students.findOneAndUpdate({_id:row._id,revision:row.revision},{$set:{
    'active.definition':definition,'active.previousWorkspace':{savedAt:new Date(),definition:active.definition,draft:active.draft},
    'active.draft':definition.tasks[active.level].starter,
  },$unset:{'active.draftSavedAt':1},$inc:{revision:1}},{new:true}).lean<LabStudent|null>();
  return upgraded??await students.findById(id).lean<LabStudent|null>();
}

studentLabs.get('/',async(req,res)=>{
  noStore(res);
  send(res,await studentView(await loadStudent(req.account._id)));
});
// The overview never needs project files, submissions, test cases or checkout details.
studentLabs.get('/learning',async(req,res)=>{
  noStore(res);
  await requireVirtualLabsAvailable();
  const {students}=await labStorage();
  const row=await students.findById(req.account._id)
    .select('active.finished active.definition.title active.definition.slug active.level awards.attemptId awards.domain awards.level awards.issuedAt')
    .lean<LabStudent|null>();
  const active=row?.active;
  send(res,{
    active:active&&!active.finished?{title:active.definition.title,slug:active.definition.slug,level:labLevels[active.level]}:null,
    awards:row?.awards.filter(a=>a.level!=='senior')??[],
  });
});
studentLabs.get('/catalogue',async(req,res)=>{
  noStore(res);
  await requireVirtualLabsAvailable();
  const row=await loadStudent(req.account._id);
  const active=row?.active;
  const payment=active?.level===2&&!active.finished?await labPayments.findOne({
    userId:req.account._id,labAttemptId:active._id,testMode:paymentTestMode(),
  }).select('status amountInPaise').lean():null;
  send(res,{awards:await studentAwards(row),active:active?{
    slug:active.definition.slug,level:active.level,finished:active.finished,
    review:active.submissions[active.level]?.status,
    locked:active.level===2&&!active.finished&&payment?.status!=='paid',
    paymentStatus:payment?.status,amount:payment?.amountInPaise??labFee,
  }:null});
});
studentLabs.get('/awards',async(req,res)=>{
  noStore(res);
  send(res,await studentAwards(await loadStudent(req.account._id)));
});
studentLabs.post('/start',async(req,res)=>{
  await requireVirtualLabsAvailable();
  const input=z.object({slug,replaceAttemptId:oid.optional()}).strict().parse(req.body);
  const {students,definitions}=await labStorage();
  const studentId=objectId(req.account._id);
  const row=await loadStudent(req.account._id);
  if(row?.active?.definition.slug===input.slug)return send(res,await studentView(row));
  if(row?.active){
    ensure(String(row.active._id)===input.replaceAttemptId,409,'Confirm that you want to delete your current lab workspace');
    ensure(!row.active.checkoutLease||row.active.checkoutLease.until<=new Date(),409,'Wait for your Senior checkout before switching labs');
    // Orders stay tied to the old attempt. Only an in-flight checkout write holds the switch lock.
  }else ensure(!input.replaceAttemptId,409,'Refresh the lab catalogue and try again');
  const record=await definitions.findOne({slug:input.slug,published:true}).lean();
  ensure(record,404,'This lab is unavailable');
  const definition=labDefinition.parse(record.definition);
  const active:LabAttempt={_id:new mongoose.Types.ObjectId(),definition,accepted:false,level:0,finished:false,draft:definition.tasks[0].starter,submissions:{}};
  try{
    const filter:FilterQuery<LabStudent>={...studentPath(req.account._id),revision:row?.revision??0,
      $or:[{'active.checkoutLease':{$exists:false}},{'active.checkoutLease.until':{$lte:new Date()}}]};
    const awards=(row?.awards??[]).map(award=>{
      const current=row?.active;
      return {...award,slug:award.slug??(String(award.attemptId)===String(current?._id)?current?.definition.slug:undefined),
        durationMinutes:attemptAwardMinutes(award,current)};
    });
    const updated=await students.findOneAndUpdate(filter,{$set:{active:active as Record<string,unknown>,awards},$inc:{revision:1}},{new:true,upsert:!row}).lean<LabStudent|null>();
    ensure(updated,409,'Your active lab changed. Refresh the workspace');
    send(res,await studentView(updated),201);
  }catch(error){if(duplicate(error))ensure(false,409,'Your active lab changed. Refresh the workspace');throw error;}
});

const revision=z.number().int().nonnegative();
async function ownedAttempt(id:string,userId:string,version:number){
  const {students}=await labStorage();
  const row=await students.findOne({_id:userId,'active._id':objectId(id)}).lean<LabStudent|null>();
  ensure(row?.active,404,'Lab workspace not found');
  ensure(row.revision===version,409,'This workspace changed. Reload it before continuing');
  return {row,active:row.active,students};
}

studentLabs.post('/:id/accept',async(req,res)=>{
  await requireVirtualLabsAvailable();
  const input=z.object({revision}).strict().parse(req.body);
  const {row,students}=await ownedAttempt(key(req),req.account._id,input.revision);
  const updated=await students.findOneAndUpdate({_id:row._id,revision:row.revision},{$set:{'active.accepted':true},$inc:{revision:1}},{new:true}).lean<LabStudent|null>();
  ensure(updated,409,'This workspace changed. Reload it before continuing');
  send(res,await studentView(updated));
});

async function editable(row:LabStudent,active:LabAttempt){
  ensure(active.accepted&&!active.finished&&active.submissions[active.level]?.status!=='pending',409,'This task is not open for editing');
  if(active.level===2)ensure(await seniorPaid(row._id,active._id),403,'Unlock Senior Developer before opening this task');
}

studentLabs.patch('/:id/draft',async(req,res)=>{
  const input=z.object({revision,files}).strict().parse(req.body);
  const {row,active,students}=await ownedAttempt(key(req),req.account._id,input.revision);
  await editable(row,active);
  const savedAt=new Date();
  const updated=await students.findOneAndUpdate({_id:row._id,revision:row.revision},{$set:{'active.draft':input.files,'active.draftSavedAt':savedAt},$inc:{revision:1}},{new:true}).select('revision').lean();
  ensure(updated,409,'This workspace changed. Reload it before continuing');
  send(res,{revision:updated.revision,savedAt});
});

const sourceNames={html:'index.html',css:'styles.css',js:'script.js'};
const displayResult=(value:unknown)=>(JSON.stringify(value)??'missing').slice(0,220);
async function assess(active:LabAttempt,submitted:LabFiles){
  const checks=active.definition.tasks[active.level].checks;
  const toolchain=active.definition.toolchain;
  if(toolchain){
    const outcomes=[];
    for(const check of checks){
      if(check.kind!=='program')continue;
      const result=await runLabProgram(toolchain,submitted.program??'',check.stdin);
      const output=result.stdout.trim().replace(/\r\n/g,'\n');
      const passed=!result.timedOut&&result.exitCode===0&&
        (check.expected===undefined||(check.stdin?output===check.expected:output.includes(check.expected)));
      outcomes.push({label:check.label,passed,reproduce:check.stdin?'Run with input '+JSON.stringify(check.stdin.trim()):'Run the project without input.',
        result:result.timedOut?'Execution timed out.':passed?'Passed.':(result.stderr||result.stdout||'No output.').slice(0,450)});
    }
    return outcomes;
  }
  const routes=apiRoutes.safeParse(parseApi(submitted.api));
  if(active.definition.workspace!=='frontend')ensure(routes.success,400,'Fix the API routes JSON before submitting');
  return checks.filter(check=>check.kind!=='program').map(check=>{
    if(check.kind==='source'){
      const passed=submitted[check.file].includes(check.contains);
      return {label:check.label,passed,reproduce:'Open '+sourceNames[check.file]+' and check the matching requirement in the task brief.',
        result:passed?'Matching source found. Test the behaviour in Preview.':'The expected source pattern was not found.'};
    }
    const route=simulateRequest(routes.data??[],check);
    const body=route?.body;
    const value=typeof body==='object'&&body!==null&&Object.hasOwn(body,check.field)?(body as Record<string,unknown>)[check.field]:undefined;
    return {label:check.label,passed:route.status===check.status&&isDeepStrictEqual(value,check.expected),
      reproduce:check.method+' '+check.path+(check.body===undefined?'':' · body '+displayResult(check.body)),
      result:'Received HTTP '+route.status+' and '+check.field+' = '+displayResult(value)+'. Expected HTTP '+check.status+' and '+check.field+' = '+displayResult(check.expected)+'.'};
  });
}

studentLabs.post('/:id/checks',async(req,res)=>{
  noStore(res);
  await requireVirtualLabsAvailable();
  const input=z.object({revision,files}).strict().parse(req.body);
  const {row,active}=await ownedAttempt(key(req),req.account._id,input.revision);
  await editable(row,active);
  send(res,{checks:await assess(active,input.files),manualReview:active.definition.tasks[active.level].manualReview});
});

studentLabs.post('/:id/run',async(req,res)=>{
  noStore(res);
  await requireVirtualLabsAvailable();
  const input=z.object({revision,source:z.string().max(10_000),stdin:z.string().max(1800)}).strict().parse(req.body);
  const {row,active}=await ownedAttempt(key(req),req.account._id,input.revision);
  await editable(row,active);
  const toolchain=active.definition.toolchain;
  ensure(toolchain,400,'This workspace uses its own preview');
  send(res,await runLabProgram(toolchain,input.source,input.stdin));
});

function approved(row:LabStudent,active:LabAttempt,name:string){
  if(active.level>=1){
    const level=active.level===2?'senior':'junior';
    if(!row.awards.some(award=>String(award.attemptId)===String(active._id)&&(award.level??'junior')===level)){
      row.awards.push({attemptId:active._id,name,domain:active.definition.title,slug:active.definition.slug,issuedAt:new Date(),level,durationMinutes:labDurationMinutes(active.definition,level)});
    }
  }
  if(active.level===2){active.finished=true;return;}
  const previousStarter=active.definition.tasks[active.level].starter;
  active.level+=1;
  const nextStarter=active.definition.tasks[active.level].starter;
  for(const [file,starter] of Object.entries(nextStarter) as [keyof LabFiles,string][]){
    if(active.draft[file]===previousStarter[file])active.draft[file]=starter;
  }
}

studentLabs.post('/:id/submit',async(req,res)=>{
  await requireVirtualLabsAvailable();
  const input=z.object({revision,files,notes:z.string().trim().max(1500).default('')}).strict().parse(req.body);
  const {row,active,students}=await ownedAttempt(key(req),req.account._id,input.revision);
  await editable(row,active);
  const toolchain=active.definition.toolchain;
  const manualOnly=Boolean(toolchain&&toolchain!=='design'&&!config.LAB_RUNNER_ENABLED);
  if(manualOnly)ensure(input.files.program?.trim(),400,'Enter a project file before submitting');
  const checks=manualOnly?[]:await assess(active,input.files);
  const status=checks.every(check=>check.passed)?(manualOnly||active.definition.tasks[active.level].manualReview?'pending':'approved'):'revision';
  active.draft=input.files;
  active.draftSavedAt=new Date();
  active.submissions[active.level]={files:input.files,notes:input.notes,submittedAt:new Date(),status,checks};
  if(status==='approved')approved(row,active,req.account.fullName);
  const next=await students.findOneAndUpdate({_id:row._id,revision:row.revision},{$set:{active,awards:row.awards},$inc:{revision:1}},{new:true}).lean<LabStudent|null>();
  ensure(next,409,'This workspace changed. Reload it before continuing');
  if(status==='pending'){
    // The workspace has committed in the lab database. Never ask for a duplicate submission on alert failure.
    try{
      const admins=await users.find({role:'admin',accountStatus:'active'}).select('_id').lean();
      const body=req.account.fullName+' submitted '+active.definition.tasks[active.level].title+' for '+active.definition.title+' ('+labLevels[active.level]+').';
      if(admins.length)await notifications.insertMany(admins.map(({_id})=>({
        userId:_id,title:'Lab submission awaiting review',body,href:'/admin/virtual-labs',popup:true,
      })),{ordered:false});
    }catch{console.error('Could not deliver lab review notifications');}
  }
  send(res,await studentView(next));
});

labTools.post('/request',async(req,res)=>{
  if(req.account.role!=='admin')await requireVirtualLabsAvailable();
  const input=z.object({routes:z.string().max(10_000),request:apiRequest}).strict().parse(req.body);
  const routes=apiRoutes.parse(parseApi(input.routes));
  const {status,body}=simulateRequest(routes,input.request);
  send(res,{status,body});
});

studentLabs.post('/awards/:id/:level/reissue',async(req,res)=>{
  await requireVirtualLabsAvailable();
  const level=z.enum(['junior','senior']).parse(req.params.level);
  const attemptId=key(req),userId=req.account._id,issueDate=indiaDay(new Date());
  const {students}=await labStorage();
  const award={attemptId:objectId(attemptId),level:level==='junior'?{$ne:'senior'}:'senior'};
  const filter={_id:userId,awards:{$elemMatch:award}};
  if(level==='junior'){
    // Bump the revision so stale workspace writes cannot restore an old award date.
    const result=await students.updateOne(filter,{$set:{'awards.$.issuedAt':issueDate},$inc:{revision:1}});
    ensure(result.matchedCount,404,'Junior certificate unavailable');
  }else{
    ensure(await students.exists(filter),404,'Senior certificate unavailable');
    // The verified certificate in the main database owns the issue date. Preserve the lab completion timestamp.
    await transaction(async()=>{
      const testMode=paymentTestMode();
      const cert=await labCertificates.findOne({attemptId,userId,status:'issued',testMode}).lean();
      ensure(cert&&await labPayments.exists({_id:cert.paymentId,userId,labAttemptId:attemptId,status:'paid',testMode}),404,'Certificate unavailable');
      await labCertificates.updateOne({_id:cert._id,status:'issued'},{$set:{issueDate}});
      await audit(userId,'document.reissue',cert._id,{document:'lab',issueDate});
    });
  }
  send(res,{issueDate});
});

studentLabs.get('/awards/:id/pdf',async(req,res)=>{
  const {students}=await labStorage();
  const row=await students.findById(req.account._id).select('awards active._id active.definition').lean<Pick<LabStudent,'active'|'awards'>|null>();
  const award=row?.awards.find(item=>String(item.attemptId)===key(req)&&item.level!=='senior');
  ensure(award,404,'Lab certificate not found');
  servePdf(req,res,await labCertificatePdf({...award,durationMinutes:await resolveLabAwardMinutes(award,row?.active)}),'DInterns-Virtual-Lab-Junior-Certificate');
});
studentLabs.get('/awards/:id/senior/pdf',async(req,res)=>{
  const row=await loadStudent(req.account._id);
  const award=row?.awards.find(item=>String(item.attemptId)===key(req)&&item.level==='senior');
  ensure(row&&award,404,'Lab completion certificate not found');
  const certificate=await syncLabCertificate(row._id,award,await resolveLabAwardMinutes(award,row.active));
  ensure(certificate?.status==='issued'&&certificate.certificateId,409,'This lab completion certificate is unavailable');
  servePdf(req,res,await labCertificatePdf({...award,name:certificate.candidateName,domain:certificate.domainName,issuedAt:certificate.issueDate,durationMinutes:certificate.durationMinutes,certificateId:certificate.certificateId}),'DInterns-Virtual-Lab-Verified-Certificate');
});

adminLabs.get('/',async(_req,res)=>{
  noStore(res);
  const {definitions,students}=await labStorage();
  const [labs,access]=await Promise.all([
    definitions.find().sort({createdAt:1,_id:1}).lean(),
    students.aggregate<{_id:string;total:number}>([
      {$match:{'active.definition.slug':{$exists:true}}},
      {$group:{_id:'$active.definition.slug',total:{$sum:1}}},
    ]),
  ]);
  const counts=new Map(access.map(row=>[row._id,row.total]));
  send(res,labs.map(lab=>({...lab,studentCount:counts.get(lab.slug??'')??0})));
});

adminLabs.get('/:id/students',async(req,res)=>{
  noStore(res);
  const {page,level}=labStudentFilters.parse(req.query);
  const {definitions,students}=await labStorage();
  const lab=await definitions.findById(key(req)).select('slug').lean();
  ensure(lab?.slug,404,'Lab not found');
  const match={'active.definition.slug':lab.slug,...(level===undefined?{}:{'active.level':Number(level)})};
  const limit=20;
  const [data,total]=await Promise.all([
    students.find(match).select('_id updatedAt active._id active.accepted active.level active.finished active.submissions.0.status active.submissions.1.status active.submissions.2.status active.definition.tasks.title')
      .sort({updatedAt:-1,_id:-1}).skip((page-1)*limit).limit(limit).lean<(LabStudent&{updatedAt?:Date})[]>(),
    students.countDocuments(match),
  ]);
  const [accounts,transactions]=await Promise.all([
    users.find({_id:{$in:data.map(row=>row._id)}}).select('fullName email').lean(),
    labPayments.find({labAttemptId:{$in:data.map(row=>row.active!._id)},testMode:paymentTestMode()})
      .select('userId labAttemptId status amountInPaise testMode').lean(),
  ]);
  const byStudent=new Map(accounts.map(account=>[String(account._id),account]));
  const byAttempt=new Map(transactions.map(payment=>[String(payment.labAttemptId),payment]));
  const items=data.map(row=>{
    const active=row.active!;
    const account=byStudent.get(String(row._id));
    const transaction=byAttempt.get(String(active._id));
    const payment=transaction&&String(transaction.userId)===String(row._id)?transaction:undefined;
    const submitted=active.submissions?.[active.level]?.status;
    const completed=active.finished?3:active.level;
    const status=active.finished?'Completed':submitted==='pending'?'Awaiting review':submitted==='revision'?'Changes requested':
      active.level===2&&payment?.status!=='paid'?'Senior locked':active.accepted?'In progress':'Briefing pending';
    return {_id:row._id,name:account?.fullName,email:account?.email,level:labLevels[active.level],completed,status,
      task:active.definition.tasks[active.level]?.title,updatedAt:row.updatedAt,
      payment:payment?{_id:payment._id,status:payment.status,amountInPaise:payment.amountInPaise,testMode:payment.testMode}:undefined};
  });
  send(res,{items,total,page,limit});
});
adminLabs.post('/',async(req,res)=>{
  const definition=labDefinition.parse(req.body);
  const {definitions}=await labStorage();
  try{send(res,await definitions.create({slug:definition.slug,definition,published:definition.published,revision:1}),201);}
  catch(error){if(duplicate(error))ensure(false,409,'This lab URL is already in use');throw error;}
});
adminLabs.patch('/:id',async(req,res)=>{
  const input=z.object({revision,definition:labDefinition}).strict().parse(req.body);
  const {definitions}=await labStorage();
  const updated=await definitions.findOneAndUpdate({_id:key(req),slug:input.definition.slug,revision:input.revision},
    {$set:{definition:input.definition,published:input.definition.published},$inc:{revision:1}},{new:true});
  ensure(updated,409,'This lab changed. Reload it before saving');
  send(res,updated);
});

adminLabs.patch('/:id/visibility',async(req,res)=>{
  const input=z.object({revision,published:z.boolean()}).strict().parse(req.body);
  const {definitions}=await labStorage();
  const updated=await definitions.findOneAndUpdate({_id:key(req),revision:input.revision},{
    $set:{published:input.published,'definition.published':input.published},$inc:{revision:1},
  },{new:true});
  ensure(updated,409,'This lab changed. Reload it before updating visibility');
  send(res,updated);
});

adminLabs.get('/reviews',async(_req,res)=>{
  const {students}=await labStorage();
  const filter={$or:[0,1,2].map(level=>({['active.submissions.'+level+'.status']:'pending'}))};
  const list=await students.find(filter).sort({updatedAt:1}).limit(50).lean<LabStudent[]>();
  const accounts=await users.find({_id:{$in:list.map(row=>row._id)}}).select('fullName email').lean();
  const byId=new Map(accounts.map(account=>[String(account._id),account]));
  send(res,list.flatMap(row=>{
    const active=row.active,account=byId.get(String(row._id));
    if(!active||!account)return [];
    const submission=active.submissions[active.level];
    if(submission?.status!=='pending')return [];
    return [{userId:row._id,attemptId:active._id,revision:row.revision,name:account.fullName,email:account.email,domain:active.definition.title,workspace:active.definition.workspace,toolchain:active.definition.toolchain,
      level:labLevels[active.level],task:active.definition.tasks[active.level].title,submission}];
  }));
});
adminLabs.post('/reviews/:id',async(req,res)=>{
  const input=z.object({userId:oid,revision,decision:z.enum(['approved','revision']),feedback:z.string().trim().min(3).max(1500)}).strict().parse(req.body);
  const {row,active,students}=await ownedAttempt(key(req),input.userId,input.revision);
  const submission:LabSubmission|undefined=active.submissions[active.level];
  ensure(submission?.status==='pending',409,'This submission is no longer awaiting review');
  const account=await users.findById(row._id).select('fullName').lean();
  ensure(account,404,'Student account not found');
  if(input.decision==='approved'&&active.level===2)ensure(await seniorPaid(row._id,active._id),409,'This Senior payment is no longer valid');
  Object.assign(submission,{status:input.decision,feedback:input.feedback});
  if(input.decision==='approved')approved(row,active,account.fullName);
  const updated=await students.updateOne({_id:row._id,revision:row.revision},{$set:{active,awards:row.awards},$inc:{revision:1}});
  ensure(updated.modifiedCount,409,'This submission changed. Reload the review queue');
  if(active.finished&&input.decision==='approved'){
    const award=row.awards.find(item=>item.level==='senior'&&String(item.attemptId)===String(active._id));
    if(award)await syncLabCertificate(row._id,award,attemptAwardMinutes(award,active)).catch(error=>{console.error('Lab certificate will sync on next student access.',error);});
  }
  send(res,{status:input.decision});
});

// The preview is sandboxed even when its URL is opened outside the workspace.
labPreview.get('/python',pythonLabFrame);
labPreview.get('/',(_req,res)=>{
  const origins=[...new Set([config.FRONTEND_URL,config.PUBLIC_SITE_URL])].join(' ');
  res.removeHeader('X-Frame-Options');
  res.set({'Content-Security-Policy':"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors "+origins,
    'Cross-Origin-Resource-Policy':'cross-origin','Referrer-Policy':'no-referrer'});
  res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><script>
  addEventListener('message', event => {
    if (event.source !== parent || !${JSON.stringify([config.FRONTEND_URL,config.PUBLIC_SITE_URL])}.includes(event.origin) || event.data?.type !== 'dinterns-lab-preview') return;
    const {html,css,js,api} = event.data.files;
    if (event.data.desktopContext === true) {
      addEventListener('contextmenu', click => {
        if (!click.isTrusted) return;
        click.preventDefault();
        parent.postMessage({type:'dinterns-lab-context',x:click.clientX,y:click.clientY},event.origin);
      },true);
      addEventListener('pointerdown', click => {
        if (click.isTrusted) parent.postMessage({type:'dinterns-lab-context-close'},event.origin);
      },true);
    }
    if (event.data.captureConsole === true) {
      let messages=0;
      const publish=(level,values)=>{
        if (messages++>=80) return;
        parent.postMessage({type:'dinterns-lab-console',level,message:values.slice(0,6).map(value=>{
          if (value instanceof Error) return value.name+': '+value.message;
          if (typeof value==='string') return value.slice(0,700);
          try { return (JSON.stringify(value)??String(value)).slice(0,700); } catch { return String(value).slice(0,700); }
        }).join(' ').slice(0,900)},event.origin);
      };
      for (const level of ['log','warn','error']) {
        const original=console[level].bind(console);
        console[level]=(...args)=>{ original(...args);publish(level,args); };
      }
      addEventListener('error',failure=>publish('error',[failure.message||'Preview failed to load a resource.']));
      addEventListener('unhandledrejection',failure=>publish('error',[failure.reason]));
    }
    const createStorage = (entries,changed) => {
      const data = new Map(entries);
      return {get length(){ return data.size; }, key:index=>[...data.keys()][index]??null, getItem:key=>data.get(String(key))??null,
        setItem:(key,value)=>{data.set(String(key),String(value));changed([...data]);},
        removeItem:key=>{data.delete(String(key));changed([...data]);}, clear:()=>{data.clear();changed([]);}};
    };
    const local = createStorage(event.data.storage, entries => parent.postMessage({type:'dinterns-lab-storage',entries},event.origin));
    Object.defineProperty(window,'localStorage',{value:local});
    Object.defineProperty(window,'sessionStorage',{value:createStorage([],()=>{})});
    let routes = [];
    try { const parsed = JSON.parse(api); if(Array.isArray(parsed)) routes = parsed; } catch {}
    window.fetch = async (input, options = {}) => {
      const method = String(options.method ?? input?.method ?? 'GET').toUpperCase();
      const url = new URL(typeof input === 'string' ? input : input.url,'https://simulator.invalid');
      if (url.origin !== 'https://simulator.invalid') throw new TypeError('Only the local API simulator is available');
      let body;
      try { body=JSON.parse(options.body ?? (input instanceof Request ? await input.clone().text() : 'null')); } catch {}
      const candidates=routes.filter(item=>item?.method===method&&item.path===url.pathname);
      const route=candidates.find(({when})=>{
        if(!when)return false;
        const present=body!==null&&typeof body==='object'&&Object.hasOwn(body,when.field);
        const value=present?body[when.field]:undefined;
        if(when.operator==='missing')return !present;
        if(when.operator==='equals')return present&&value===when.value;
        return when.operator==='atMost'&&typeof value==='number'&&typeof when.value==='number'&&value<=when.value;
      })??candidates.find(item=>!item.when);
      const status = route?.status ?? 404;
      return new Response([204,205,304].includes(status) ? null : JSON.stringify(route?route.body:{error:'route_not_found'}),{status,headers:{'Content-Type':'application/json'}});
    };
    const parsed = new DOMParser().parseFromString(html,'text/html');
    parsed.querySelectorAll('base,meta,script,iframe,object,embed').forEach(node => node.remove());
    document.body.innerHTML = parsed.body.innerHTML;
    const style = document.createElement('style'); style.textContent = css; document.head.append(style);
    const script = document.createElement('script'); script.textContent = js; document.body.append(script);
  });
  </script></body></html>`);
});
