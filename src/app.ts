import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import {rateLimit} from 'express-rate-limit';
import mongoose from 'mongoose';
import multer from 'multer';
import {z} from 'zod';
import {config,paymentsConfigured,policyVersion,rulesVersion} from './config.js';
import {authentication,auth,role} from './auth.js';
import {student,publicDomains} from './workflow.js';
import {admin} from './admin.js';
import {coordinatorApply,coordinatorDashboard,paymentTestMode} from './coordinators.js';
import {contactRoutes,conversationRoutes,notificationRoutes,supportRoutes} from './communication.js';
import {paymentRoutes,payuReturn,payuWebhook,webhook} from './payments.js';
import {certificates,examCertificates,reviews,settings} from './models.js';
import {enrollmentCode,HttpError,noStore,send} from './http.js';
import {adminExams,examCatalogue,examCertificateFee,studentExams} from './exams.js';
import {adminSupportMails,resendWebhook} from './support-mails.js';

export function createApp(){
  const app=express();
  app.disable('x-powered-by');
  app.set('trust proxy',config.TRUST_PROXY_HOPS);
  app.use(helmet({crossOriginResourcePolicy:{policy:'same-site'}}));
  app.get('/health',(_req,res)=>{
    const revision=process.env.RENDER_GIT_COMMIT;
    if(revision&&/^[a-f0-9]{40}$/.test(revision))res.set('X-DInterns-Revision',revision);
    const ready=mongoose.connection.readyState===1;
    res.status(ready?200:503).json({status:ready?'ok':'unavailable'});
  });
  app.post('/api/payments/webhook',express.raw({type:'application/json',limit:'128kb'}),webhook);
  const payuLimiter=rateLimit({windowMs:60_000,limit:240});
  const payuForm=express.urlencoded({extended:false,limit:'32kb',parameterLimit:80});
  app.post('/api/payments/payu/return',payuLimiter,payuForm,payuReturn);
  app.post('/api/payments/payu/webhook',payuLimiter,payuForm,express.json({limit:'32kb'}),payuWebhook);
  app.post('/api/webhooks/resend',express.raw({type:'application/json',limit:'256kb'}),resendWebhook);
  app.use('/api',cors({
    origin:(origin,callback)=>callback(null,origin===config.FRONTEND_URL),credentials:true,
    allowedHeaders:['Content-Type','X-DInterns'],methods:['GET','POST','PATCH','DELETE','OPTIONS'],maxAge:600,
  }));
  app.use('/api',rateLimit({
    windowMs:60_000,limit:config.NODE_ENV==='test'?2000:240,
    // Sign-in has its own traffic and account limits.
    skip:req=>req.method==='POST'&&/^\/auth\/login\/?$/i.test(req.path),
  }));
  app.use('/api',(req,res,next)=>{
    if(!['GET','HEAD','OPTIONS'].includes(req.method)&&(req.get('Origin')!==config.FRONTEND_URL||req.get('X-DInterns')!=='web')){
      return next(new HttpError(403,'The request origin could not be verified'));
    }
    next();
  });
  app.use(express.json({limit:'64kb'}),cookieParser());
  app.use('/api/auth',authentication);
  app.use('/api/contact',contactRoutes);
  app.use('/api/internships',publicDomains);
  app.use('/api/examinations',examCatalogue);
  app.post('/api/certificates/verify',rateLimit({windowMs:60_000,limit:12}),async(req,res)=>{
    noStore(res);
    const {id}=z.object({id:z.union([enrollmentCode,z.string().trim().toUpperCase().regex(/^DI\/EXAM\/[A-F0-9]{16}$/)])}).strict().parse(req.body);
    if(/^DI\/EXAM\/[A-F0-9]{16}$/.test(id)){
      const certificate=await examCertificates.findOne({certificateId:id,testMode:paymentTestMode()}).select('candidateName examName completedAt certificateId issueDate status -_id').lean();
      if(!certificate||certificate.status!=='issued')return send(res,{status:certificate?.status==='revoked'?'revoked':'invalid'});
      return send(res,{...certificate,type:'examination'});
    }
    const row=await certificates.findOne({certificateId:id}).select('candidateName domainName startDate endDate certificateId issueDate status -_id').lean();
    if(!row||row.status!=='issued')return send(res,{status:row?.status==='revoked'?'revoked':'invalid'});
    send(res,row);
  });
  app.get('/api/reviews/public',async(req,res)=>{
    noStore(res);
    const page=z.coerce.number().int().min(1).max(1000).default(1).parse(req.query.page);
    const limit=z.coerce.number().int().min(1).max(50).default(9).parse(req.query.limit);
    const visibility=await settings.findOne({key:'main'}).select('showPublicReviews').lean();
    if(visibility?.showPublicReviews===false)return send(res,{visible:false,items:[],average:0,total:0,page,limit});
    const [{items,stats}]=await reviews.aggregate([
      {$match:{consent:true,moderation:'approved'}},
      {$lookup:{from:'certificates',localField:'enrollmentId',foreignField:'enrollmentId',as:'certificate'}},
      {$match:{'certificate.status':'issued'}},
      {$facet:{items:[{$sort:{createdAt:-1,_id:-1}},{$skip:(page-1)*limit},{$limit:limit},{$project:{displayName:1,domainName:1,rating:1,text:1,createdAt:1,verified:{$literal:true}}}],
        stats:[{$group:{_id:null,average:{$avg:'$rating'},total:{$sum:1}}}]}},
    ]);
    send(res,{visible:true,items,average:stats[0]?.average??0,total:stats[0]?.total??0,page,limit});
  });
  app.get('/api/settings/public',async(_req,res)=>{
    const row=await settings.findOne({key:'main'}).lean();
    send(res,{policyVersion,rulesVersion,fee:config.CERTIFICATE_FEE_PAISE,examCertificateFee,paymentsConfigured,promoCodesEnabled:true,reviewTime:row?.reviewTime||''});
  });
  app.use('/api/student/examinations',auth,role('student','coordinator'),studentExams);
  app.use('/api/student',auth,role('student','coordinator'),student);
  app.use('/api/coordinator-application',auth,role('student','coordinator'),coordinatorApply);
  app.use('/api/coordinator',auth,role('coordinator'),coordinatorDashboard);
  app.use('/api/admin/examinations',auth,role('admin'),adminExams);
  app.use('/api/admin/support-mails',auth,role('admin'),adminSupportMails);
  app.use('/api/admin',auth,role('admin'),admin);
  app.use('/api/payments',auth,role('student','coordinator'),paymentRoutes);
  app.use('/api/notifications',auth,notificationRoutes);
  app.use('/api/conversations',auth,conversationRoutes);
  app.use('/api/support',auth,role('student','coordinator'),supportRoutes);
  app.use((_req,_res,next)=>next(new HttpError(404,'Route not found')));
  const handler:express.ErrorRequestHandler=(error,req,res,next)=>{
    if(res.headersSent)return next(error);
    if(error instanceof HttpError){res.status(error.status).json({error:{message:error.message}});return;}
    if(error instanceof z.ZodError){res.status(400).json({error:{message:error.issues.map(issue=>(issue.path.length?issue.path.join('.')+': ':'')+issue.message).join(' · '),fields:error.flatten().fieldErrors}});return;}
    if(error instanceof multer.MulterError){
      const tooLarge=error.code==='LIMIT_FILE_SIZE';
      const message=tooLarge?'The file is too large. Task PDFs can be up to 10 MB and images up to 5 MB.':'Upload rejected: '+error.message;
      res.status(tooLarge?413:400).json({error:{message}});return;
    }
    if(error?.type==='entity.too.large'||error?.type==='entity.parse.failed'){res.status(error.status).json({error:{message:'Invalid request body'}});return;}
    console.error('Unhandled API error',req.method,error?.name,error?.code);
    res.status(500).json({error:{message:'Something went wrong. Please try again'}});
  };
  app.use(handler);
  return app;
}
