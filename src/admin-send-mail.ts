import {formatAdminMessage} from './admin-mail-format.js';
import {Router} from 'express';
import {Types,type PipelineStage} from 'mongoose';
import {z} from 'zod';
import {config} from './config.js';
import {sendMail,sendMailBatch} from './email.js';
import {mailRouteAvailable} from './mail-routing.js';
import {date,duplicate,email,ensure,escaped,key,noStore,oid,send,string} from './http.js';
import {adminMailTemplates,domains,enrollments,examAttempts,users} from './models.js';
import {internshipProgress,progressStages} from './admin-internship-progress.js';
import {stages} from './workflow.js';

export const adminSendMail=Router();
adminSendMail.use((_req,res,next)=>{noStore(res);next();});

const recipientFields=z.object({email:z.string().trim().pipe(email)});
const activity=z.object({type:z.enum(['internship','exam']),id:oid}).strict();
const contextFields=recipientFields.extend({activity:activity.optional()});
const contexts=z.array(contextFields.strict()).min(2).max(100).refine(
  list=>new Set(list.map(item=>item.email)).size===list.length,'Add each recipient only once',
);
const draftFields=z.object({
  subject:string(1,150).regex(/^[^\r\n]+$/,'Enter a single-line subject'),
  message:string(1,5000),
});
const templateFields=draftFields.extend({name:string(1,80)}).strict();
const recipientFilters=z.object({
  all:z.literal('1').optional(),q:string(0,100).default(''),page:z.coerce.number().int().min(1).max(10000).default(1),
  from:date.optional(),to:date.optional(),domain:oid.optional(),
  progress:z.string().refine(value=>Object.hasOwn(progressStages,value),'Invalid internship progress').optional(),
}).strict();
const indiaOffset=330*60_000;

adminSendMail.get('/options',async(_req,res)=>{
  const [domainOptions,mailConfigured]=await Promise.all([
    domains.find().select('domainName').sort({domainName:1,_id:1}).lean(),mailRouteAvailable('info'),
  ]);
  send(res,{domains:domainOptions,progress:Object.entries(progressStages).map(([value,label])=>({value,label})),
    mailConfigured,aiConfigured:Boolean(config.GEMINI_API_KEY)});
});

adminSendMail.get('/recipients',async(req,res)=>{
  const {all,q,page,from,to,domain,progress}=recipientFilters.parse(req.query);
  ensure(!from||!to||from<=to,400,'The signup start date must be before the end date');
  const filter:Record<string,unknown>={email:{$regex:/^[^\s@]+@[^\s@]+\.[^\s@]+$/}};
  if(q){
    const pattern=new RegExp(escaped(q),'i');
    filter.$or=[{fullName:pattern},{email:pattern}];
  }
  if(from||to)filter.createdAt={
    ...(from?{$gte:new Date(from.getTime()-indiaOffset)}:{}),
    ...(to?{$lt:new Date(to.getTime()+86_400_000-indiaOffset)}:{}),
  };
  const limit=20,offset=(page-1)*limit;
  const pipeline:PipelineStage[]=[{$match:filter}];
  if(domain||progress){
    const matching:PipelineStage.Lookup['$lookup']['pipeline']=[
      ...(domain?[{$match:{domainId:new Types.ObjectId(domain)}}]:[]),
      ...(progress?[{$match:{$expr:{$eq:[internshipProgress(),progress]}}}]:[]),
      {$limit:1},{$project:{_id:1}},
    ];
    pipeline.push({$lookup:{from:enrollments.collection.name,localField:'_id',foreignField:'userId',pipeline:matching,as:'matched'}},
      {$match:{'matched.0':{$exists:true}}});
  }
  if(all){
    const rows=await users.aggregate<{email:string}>([...pipeline,{$project:{_id:0,email:1}}]);
    send(res,rows.map(row=>row.email));
    return;
  }
  const [result]=await users.aggregate<{items:{email:string;fullName:string}[];count:{total:number}[]}>([
    ...pipeline,{$facet:{
      items:[{$sort:{createdAt:-1,_id:-1}},{$skip:offset},{$limit:limit},{$project:{_id:0,email:1,fullName:1}}],
      count:[{$count:'total'}],
    }},
  ]);
  send(res,{items:result.items,total:result.count[0]?.total??0,page,limit});
});

adminSendMail.get('/templates',async(_req,res)=>{
  send(res,await adminMailTemplates.find().select('name subject message').sort({nameKey:1}).lean());
});
adminSendMail.post('/templates',async(req,res)=>{
  const input=templateFields.parse(req.body);
  try{
    const {_id,name,subject,message}=await adminMailTemplates.create({...input,nameKey:input.name.toLowerCase()});
    send(res,{_id,name,subject,message},201);
  }catch(error){
    if(duplicate(error,'nameKey'))ensure(false,409,'A template with this name already exists');
    throw error;
  }
});
adminSendMail.patch('/templates/:id',async(req,res)=>{
  const input=templateFields.parse(req.body);
  try{
    const saved=await adminMailTemplates.findByIdAndUpdate(key(req),{$set:{...input,nameKey:input.name.toLowerCase()}},{new:true})
      .select('name subject message').lean();
    ensure(saved,404,'Email template not found');
    send(res,saved);
  }catch(error){
    if(duplicate(error,'nameKey'))ensure(false,409,'A template with this name already exists');
    throw error;
  }
});

const geminiResponse=z.object({candidates:z.array(z.object({
  finishReason:z.string(),
  content:z.object({parts:z.array(z.object({text:z.string().optional(),thought:z.boolean().optional()}))}).optional(),
})).optional()});

const internshipInfo=(row:Record<string,any>)=>({
  id:String(row._id),title:row.domainName,status:row.internshipStatus,
  completed:row.internshipStatus===stages.complete||Boolean(row.completedAt),
});
const examInfo=(row:Record<string,any>)=>({
  id:String(row._id),title:row.examName,completed:Boolean(row.submittedAt),
  status:row.submittedAt?(row.passed?'Passed':'Completed · Below passing score'):'In progress',
});

async function recipient(address:string){
  const user=await users.findOne({email:address}).select('fullName email').lean();
  ensure(user,404,'No DInterns account found for this email address');
  return user;
}

async function activityFor(userId:unknown,selection:z.infer<typeof activity>){
  if(selection.type==='internship'){
    const row=await enrollments.findOne({_id:selection.id,userId}).select('domainName internshipStatus completedAt').lean();
    ensure(row,404,'This internship does not belong to the recipient');
    return internshipInfo(row);
  }
  const row=await examAttempts.findOne({_id:selection.id,userId}).select('examName submittedAt passed').lean();
  ensure(row,404,'This exam does not belong to the recipient');
  return examInfo(row);
}

async function resolveContexts(inputs:z.infer<typeof contextFields>[]){
  const rows=await users.find({email:{$in:inputs.map(item=>item.email)}}).select('email fullName').lean();
  const byEmail=new Map(rows.map(user=>[user.email,user]));
  return Promise.all(inputs.map(async input=>{
  const user=byEmail.get(input.email);
  ensure(user,404,'A selected account no longer exists. Refresh your selection.');
  const related=input.activity?await activityFor(user._id,input.activity):null;
  return {user,activity:related&&{type:input.activity?.type,title:related.title,status:related.status}};
  }));
}

adminSendMail.post('/recipient',async(req,res)=>{
  const {email:address}=recipientFields.strict().parse(req.body);
  const user=await recipient(address);
  const [internships,exams]=await Promise.all([
    enrollments.find({userId:user._id}).select('domainName internshipStatus completedAt').sort({createdAt:-1,_id:-1}).lean(),
    examAttempts.aggregate([
      {$match:{userId:user._id}},
      {$sort:{createdAt:-1,_id:-1}},
      {$group:{_id:'$examId',latest:{$first:{_id:'$_id',examName:'$examName',submittedAt:'$submittedAt',passed:'$passed',createdAt:'$createdAt'}}}},
      {$replaceWith:'$latest'},
      {$sort:{createdAt:-1,_id:-1}},
    ]),
  ]);
  send(res,{email:user.email,name:user.fullName,internships:internships.map(internshipInfo),exams:exams.map(examInfo),
    mailConfigured:await mailRouteAvailable('info'),aiConfigured:Boolean(config.GEMINI_API_KEY)});
});

adminSendMail.post('/draft',async(req,res)=>{
  const body=z.object({purpose:string(3,1500)});
  const input=z.union([body.extend(contextFields.shape).strict(),body.extend({recipients:contexts}).strict()]).parse(req.body);
  ensure(config.GEMINI_API_KEY,503,'AI drafts are unavailable. Write your email manually.');
  const selection='recipients' in input?input.recipients:[input];
  const recipients=await resolveContexts(selection);
  const firstActivity=recipients[0].activity;
  const sharedActivity=recipients.every(({activity:related})=>JSON.stringify(related)===JSON.stringify(firstActivity))?firstActivity:null;
  const recipientDetails=recipients.flatMap(({user})=>[user.fullName,user.email]).filter(Boolean)
    .sort((a,b)=>b.length-a.length).map(escaped);
  const purpose=input.purpose.replace(new RegExp(recipientDetails.join('|'),'gi'),'the recipient');
  const url='https://generativelanguage.googleapis.com/v1beta/models/'+config.GEMINI_MAIL_MODEL+':generateContent';
  const response=await fetch(url,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(25_000),
    headers:{'x-goog-api-key':config.GEMINI_API_KEY,'Content-Type':'application/json'},
    body:JSON.stringify({
      systemInstruction:{parts:[{text:'Draft a concise, professional email from the DInterns team. Use the requested language or English by default. Use only facts supplied, and avoid inventing dates, approvals, results, links, or promises. If sending to a group, write one message that applies to every recipient individually. Return a subject and a plain-text message without a greeting because the email adds one automatically.'}]},
      contents:[{role:'user',parts:[{text:JSON.stringify({purpose,group:recipients.length>1,activity:sharedActivity})}]}],
      generationConfig:{maxOutputTokens:1800,responseMimeType:'application/json',responseJsonSchema:{
        type:'object',properties:{subject:{type:'string'},message:{type:'string'}},
        required:['subject','message'],additionalProperties:false,
      }},
    }),
  }).catch(()=>null);
  if(response&&!response.ok)await response.body?.cancel().catch(()=>undefined);
  ensure(response?.status!==429,429,'Gemini’s API quota was reached. Try again later or write the message manually.');
  ensure(response?.ok,502,'Could not generate an AI draft. Try again or write the message manually.');
  const result=geminiResponse.safeParse(await response.json().catch(()=>null));
  const candidate=result.data?.candidates?.[0];
  const text=candidate?.finishReason==='STOP'?candidate.content?.parts.filter(part=>!part.thought).map(part=>part.text??'').join(''):'';
  let draft:unknown;
  if(text){
    try{draft=JSON.parse(text);}catch{draft=null;}
  }
  const parsed=draftFields.safeParse(draft);
  ensure(parsed.success,502,'The AI draft was incomplete. Try again or write the message manually.');
  send(res,parsed.data);
});

function confirmDelivery(result:{ok:boolean;status?:number},isBatch=false){
  const status=result.status;
  if(result.ok)return;
  if(status===429)ensure(false,429,'The mail provider reached its sending limit. Retry this draft later.');
  if(status===401||status===403)ensure(false,502,'The mail provider rejected its credentials or sender. Check the info mail route and sender configuration.');
  if(status&&status<500)ensure(false,502,'The mail provider rejected '+(isBatch?'this batch':'this email')+'. Check the recipients and sender configuration.');
  ensure(false,502,'Could not confirm delivery. Retry the same draft to keep the existing send request ID.');
}

adminSendMail.post('/',async(req,res)=>{
  const input=contextFields.extend({...draftFields.shape,requestId:z.uuid()}).strict().parse(req.body);
  ensure(await mailRouteAvailable('info'),503,'Email sending is not configured');
  const user=await recipient(input.email);
  if(input.activity)await activityFor(user._id,input.activity);
  const {lines,formattedBody}=formatAdminMessage(input.message);
  const result=await sendMail({sender:'info',formattedBody,to:user.email,subject:input.subject,mail:{
    name:user.fullName,lines,
  }},'admin-mail/'+req.account._id+'/'+input.requestId);
  confirmDelivery(result);
  send(res,{sent:true});
});

adminSendMail.post('/batch',async(req,res)=>{
  const input=draftFields.extend({recipients:contexts,requestId:z.uuid()}).strict().parse(req.body);
  ensure(await mailRouteAvailable('info'),503,'Email sending is not configured');
  const recipients=await resolveContexts(input.recipients);
  const {lines,formattedBody}=formatAdminMessage(input.message);
  const result=await sendMailBatch(recipients.map(({user})=>({
    sender:'info',formattedBody,to:user.email,subject:input.subject,mail:{name:user.fullName,lines},
  })),'admin-mail-batch/'+req.account._id+'/'+input.requestId);
  confirmDelivery(result,true);
  send(res,{sent:true,count:recipients.length});
});
