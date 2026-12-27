import {publicRead} from './public-read.js';
import {Router,type Request,type Response} from 'express';
import multer from 'multer';
import {z} from 'zod';
import {examinations,examAttempts,examCertificates,examPayments,transaction} from './models.js';
import {audit,duplicate,ensure,HttpError,key,oid,pagination,send,string} from './http.js';
import {removeAsset,storeAsset} from './storage.js';
import {paymentTestMode} from './coordinators.js';
import {examCertificatePdf,servePdf} from './documents.js';
import {indiaDay} from './internship-lifecycle.js';
import {hasSiteReview} from './review-workflow.js';
import {examTakerCounts} from './participation.js';

export const examCertificateFee=2900;
const maxQuestions=100;
const question=z.object({
  question:string(1,1000),options:z.array(string(1,300)).min(2).max(6),correctIndex:z.number().int().min(0),
}).strict().superRefine((entry,ctx)=>{
  if(entry.correctIndex>=entry.options.length)ctx.addIssue({code:'custom',path:['correctIndex'],message:'Choose a correct option'});
  if(new Set(entry.options.map(option=>option.toLowerCase())).size!==entry.options.length)ctx.addIssue({code:'custom',path:['options'],message:'Options must be distinct'});
});
const examForm=z.object({
  name:string(2,120),totalQuestions:z.number().int().min(1).max(maxQuestions),
  passingPercentage:z.number().int().min(1).max(100),durationMinutes:z.number().int().min(1).max(240),
  questions:z.array(question).min(1).max(maxQuestions),status:z.enum(['published','draft']),
}).strict().refine(exam=>exam.totalQuestions===exam.questions.length,{path:['totalQuestions'],message:'Total questions must match the number entered'});
const examUpload=multer({storage:multer.memoryStorage(),limits:{files:1,fileSize:5*1024*1024,fields:1,fieldSize:1024*1024,parts:3}}).single('image');
const listFields='_id name totalQuestions durationMinutes passingPercentage bannerUrl';
const examListing=async(status:Record<string,unknown>,page:number,admin=false)=>{
  const limit=12;
  const fields=[...listFields.split(' '),'examTakerCount',...(admin?['status']:[])];
  const [items,total]=await Promise.all([
    examinations.aggregate([
      {$match:status},...examTakerCounts(),{$sort:{examTakerCount:-1,name:1,_id:1}},
      {$skip:(page-1)*limit},{$limit:limit},{$project:Object.fromEntries(fields.map(field=>[field,1]))},
    ]),
    examinations.countDocuments(status),
  ]);
  return {items,total,page,limit};
};
const firstPage=publicRead(()=>examListing({status:'published'},1),20000);
export const examCatalogue=Router();
examCatalogue.get('/',async(req,res)=>{
  const {page}=pagination.parse(req.query);
  send(res,page===1?await firstPage.read():await examListing({status:'published'},page));
});

export const adminExams=Router();
adminExams.get('/',async(req,res)=>{
  const {page}=pagination.parse(req.query);
  send(res,await examListing({},page,true));
});
adminExams.get('/:id',async(req,res)=>{
  const exam=await examinations.findById(key(req)).select('+questions -bannerId -createdBy').lean();
  ensure(exam,404,'Exam not found');
  send(res,exam);
});
async function saveExam(req:Request,res:Response){
  let data=req.body;
  if(req.is('multipart/form-data')){
    try{data=JSON.parse(req.body.exam);}catch{throw new HttpError(400,'Invalid exam form');}
  }
  const id=req.params.id?key(req):null;
  const {revision,...fieldsInput}=z.object({revision:z.number().int().positive().optional()}).passthrough().parse(data);
  const input=examForm.parse(fieldsInput);
  const existing=id?await examinations.findById(id).lean():null;
  ensure(!id||existing,404,'Exam not found');
  ensure(!existing||revision===existing.revision,409,'This exam changed. Reopen it and try again');
  const banner=req.file?await storeAsset(req.file,false):null;
  const fields={...input,...(banner?{bannerId:banner.id,bannerUrl:banner.url}:{})};
  const record=await (existing
    ?examinations.findOneAndUpdate({_id:id,revision:existing.revision},{$set:fields,$inc:{revision:1}},{new:true})
    :examinations.create({...fields,revision:1,createdBy:req.account._id}));
  if(!record&&banner)await removeAsset(banner.id,false).catch(()=>undefined);
  ensure(record,409,'This exam changed. Reopen it and try again');
  firstPage.clear();
  if(banner&&existing?.bannerId)await removeAsset(existing.bannerId,false).catch(()=>undefined);
  await audit(req.account._id,existing?'exam.update':'exam.create',record._id,{status:record.status,revision:record.revision});
  send(res,{_id:record._id,status:record.status},id?200:201);
}
adminExams.post('/',examUpload,saveExam);
adminExams.patch('/:id',examUpload,saveExam);

type Question=z.infer<typeof question>;
type Attempt=Record<string,any>;
const activeView=(row:Attempt)=>({
  _id:row._id,examId:row.examId,examName:row.examName,deadline:row.deadline,serverTime:new Date(),
  questions:(row.questions as Question[]).map(({question,options})=>({question,options})),answers:row.answers??{},active:true,
});
const resultView=(row:Attempt)=>({
  _id:row._id,examId:row.examId,examName:row.examName,active:false,correctCount:row.correctCount,
  totalQuestions:row.totalQuestions,passingPercentage:row.passingPercentage,passed:row.passed,
});
export async function finishAttempt(id:unknown,userId:unknown){
  const result=await transaction(async()=>{
    const row=await examAttempts.findOne({_id:id,userId}).select('+questions').lean();
    ensure(row,404,'Attempt not found');
    if(!row.active)return row;
    const correctCount=(row.questions as Question[]).reduce((count,entry,index)=>count+Number(row.answers?.[index]===entry.correctIndex),0);
    const passed=correctCount*100>=row.passingPercentage*row.totalQuestions;
    return (await examAttempts.findByIdAndUpdate(row._id,{$set:{
      active:false,correctCount,passed,submittedAt:new Date(Math.min(Date.now(),new Date(row.deadline).getTime())),
    }},{new:true}).lean())!;
  });
  firstPage.clear();
  return result;
}
async function currentAttempt(row:Attempt,userId:unknown){
  if(!row.active)return resultView(row);
  if(new Date(row.deadline).getTime()<=Date.now())return resultView(await finishAttempt(row._id,userId));
  return activeView(row);
}

export const studentExams=Router();
studentExams.get('/progress',async(req,res)=>{
  const input=z.object({ids:z.string().max(300).default('')}).parse(req.query);
  const ids=input.ids?z.array(oid).max(12).parse(input.ids.split(',')):[];
  const userId=req.account._id;
  const filter={examId:{$in:ids},userId};
  const expired=await examAttempts.find({...filter,active:true,deadline:{$lte:new Date()}}).select('_id').lean();
  await Promise.all(expired.map(row=>finishAttempt(row._id,userId)));
  const testMode=paymentTestMode();
  const [attempts,passed,certificates,orders,reviewed]=await Promise.all([
    Promise.all(ids.map(examId=>examAttempts.findOne({examId,userId}).sort({_id:-1}).lean())),
    examAttempts.distinct('examId',{...filter,passed:true}),
    examCertificates.find({...filter,testMode,status:'issued'}).select('examId certificateId requiresSiteReview').lean(),
    examPayments.find({...filter,testMode,active:true}).select('examId amountInPaise').lean(),
    hasSiteReview(userId),
  ]);
  const unlocked=new Map(certificates.map(cert=>[String(cert.examId),cert]));
  const prices=new Map(orders.map(order=>[String(order.examId),{amountInPaise:order.amountInPaise}]));
  const hasPassed=new Set(passed.map(String));
  send(res,Object.fromEntries(ids.map((id,index)=>{
    const attempt=attempts[index];
    const certificate=unlocked.get(id);
    return [id,{attempt:attempt?(attempt.active?{_id:attempt._id,active:true}:resultView(attempt)):null,
      passed:hasPassed.has(id),certificateId:certificate?.certificateId,siteReviewRequired:certificate?.requiresSiteReview===true&&!reviewed,payment:prices.get(id)}];
  })));
});
studentExams.post('/:id/start',async(req,res)=>{
  const examId=key(req),userId=req.account._id;
  const existing=await examAttempts.findOne({examId,userId,active:true}).select('+questions').lean();
  if(existing)return send(res,await currentAttempt(existing,userId));
  const exam=await examinations.findOne({_id:examId,status:'published'}).select('+questions').lean();
  ensure(exam,404,'This exam is unavailable');
  const startedAt=new Date();
  const deadline=new Date(startedAt.getTime()+exam.durationMinutes*60_000);
  try{
    const attempt=await examAttempts.create({
      examId,userId,examName:exam.name,questions:exam.questions,totalQuestions:exam.totalQuestions,
      passingPercentage:exam.passingPercentage,startedAt,deadline,active:true,answers:{},
    });
    send(res,activeView(attempt),201);
  }catch(error){
    if(!duplicate(error,'active'))throw error;
    const attempt=await examAttempts.findOne({examId,userId,active:true}).select('+questions').lean();
    ensure(attempt,409,'The exam attempt changed. Refresh and try again');
    send(res,await currentAttempt(attempt,userId));
  }
});
studentExams.get('/attempts/:id',async(req,res)=>{
  const row=await examAttempts.findOne({_id:key(req),userId:req.account._id}).select('+questions').lean();
  ensure(row,404,'Attempt not found');
  send(res,await currentAttempt(row,req.account._id));
});
studentExams.patch('/attempts/:id/answer',async(req,res)=>{
  const {index,option}=z.object({index:z.number().int().min(0).max(maxQuestions-1),option:z.number().int().min(0).max(5)}).strict().parse(req.body);
  const row=await examAttempts.findOne({_id:key(req),userId:req.account._id}).select('+questions').lean();
  ensure(row,404,'Attempt not found');
  if(!row.active)return send(res,resultView(row));
  ensure(option<(row.questions[index]?.options.length??0),400,'Choose a valid answer');
  const update=await examAttempts.updateOne({_id:row._id,active:true,deadline:{$gt:new Date()}},{$set:{['answers.'+index]:option}});
  if(!update.matchedCount)return send(res,resultView(await finishAttempt(row._id,req.account._id)));
  send(res,{saved:true});
});
studentExams.post('/attempts/:id/submit',async(req,res)=>send(res,resultView(await finishAttempt(key(req),req.account._id))));
studentExams.post('/:id/certificate/reissue',async(req,res)=>{
  const userId=req.account._id,examId=key(req),testMode=paymentTestMode(),issueDate=indiaDay(new Date());
  await transaction(async()=>{
    const cert=await examCertificates.findOne({examId,userId,status:'issued',testMode}).lean();
    ensure(cert&&await examPayments.exists({_id:cert.paymentId,userId,examId,testMode,status:'paid'}),404,'Certificate unavailable');
    ensure(!cert.requiresSiteReview||await hasSiteReview(userId),409,'Submit your site review first');
    await examCertificates.updateOne({_id:cert._id,status:'issued'},{$set:{issueDate}});
    await audit(userId,'document.reissue',cert._id,{document:'exam',issueDate});
  });
  send(res,{issueDate});
});
studentExams.get('/:id/certificate',async(req,res)=>{
  ensure(req.get('X-DInterns')==='web',403,'Open the certificate from Skill Certification');
  const cert=await examCertificates.findOne({examId:key(req),userId:req.account._id,status:'issued',testMode:paymentTestMode()}).lean();
  ensure(cert,404,'Unlock this certificate first');
  ensure(!cert.requiresSiteReview||await hasSiteReview(req.account._id),409,'Submit your DInterns site review before downloading the certificate');
  const pdf=await examCertificatePdf(cert);
  ensure(await examCertificates.exists({_id:cert._id,status:'issued'}),409,'The certificate changed. Refresh and try again');
  servePdf(req,res,pdf,'DInterns-Examination-Certificate');
});
