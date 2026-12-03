import {Router} from 'express';
import {z} from 'zod';
import {config} from './config.js';
import {sendMail,sendMailBatch} from './email.js';
import {mailRouteAvailable} from './mail-routing.js';
import {email,ensure,escaped,noStore,oid,send,string} from './http.js';
import {enrollments,examAttempts,users} from './models.js';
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

async function resolveContext(input:z.infer<typeof contextFields>){
  const user=await recipient(input.email);
  const related=input.activity?await activityFor(user._id,input.activity):null;
  return {user,activity:related&&{type:input.activity?.type,title:related.title,status:related.status}};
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
  const recipients=await Promise.all(selection.map(resolveContext));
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

adminSendMail.post('/',async(req,res)=>{
  const input=contextFields.extend({...draftFields.shape,requestId:z.uuid()}).strict().parse(req.body);
  ensure(await mailRouteAvailable('info'),503,'Email sending is not configured');
  const user=await recipient(input.email);
  if(input.activity)await activityFor(user._id,input.activity);
  const result=await sendMail({sender:'info',to:user.email,subject:input.subject,mail:{
    name:user.fullName,lines:input.message.split(/\r?\n\s*\r?\n/),
  }},'admin-mail/'+req.account._id+'/'+input.requestId);
  ensure(result.ok,502,result.status?'The mail provider could not send this email. Please try again.':'Could not confirm whether the email was sent. Retry this same draft to avoid sending it twice.');
  send(res,{sent:true});
});

adminSendMail.post('/batch',async(req,res)=>{
  const input=draftFields.extend({recipients:contexts,requestId:z.uuid()}).strict().parse(req.body);
  ensure(await mailRouteAvailable('info'),503,'Email sending is not configured');
  const recipients=await Promise.all(input.recipients.map(resolveContext));
  const lines=input.message.split(/\r?\n\s*\r?\n/);
  const result=await sendMailBatch(recipients.map(({user})=>({
    sender:'info',to:user.email,subject:input.subject,mail:{name:user.fullName,lines},
  })),'admin-mail-batch/'+req.account._id+'/'+input.requestId);
  ensure(result.ok,502,result.status?'The mail provider could not send this batch. Please try again.':'Could not confirm whether the emails were sent. Retry this same draft to avoid sending them twice.');
  send(res,{sent:true,count:recipients.length});
});
