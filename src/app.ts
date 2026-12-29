import {webmail,customMail} from './webmail.js';
import {publicSettings} from './public-settings.js';
import {factorRoutes} from './admin-factor.js';
import {operations,maintenanceGate} from './operations.js';
import {linkedin,linkedinEnabled} from './linkedin.js';
import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import {rateLimit} from 'express-rate-limit';
import {limitOptions} from './request-limits.js';
import mongoose from 'mongoose';
import {publicUpdates,manageUpdates} from './updates.js';
import multer from 'multer';
import {z} from 'zod';
import {config,paymentsConfigured,policyVersion,rulesVersion} from './config.js';
import {authentication,auth,role} from './auth.js';
import {student,publicDomains,myIdentityCard,adminIdentityCard,identityQr,verifyIdentity} from './workflow.js';
import {admin,communityCounts} from './admin.js';
import {coordinatorApply,coordinatorDashboard,paymentTestMode} from './coordinators.js';
import {contactRoutes,conversationRoutes,notificationRoutes,supportRoutes} from './communication.js';
import {paymentRoutes,payuReturn,payuWebhook,webhook} from './payments.js';
import {certificates,examCertificates,labCertificates,labPayments} from './models.js';
import {publicReviews,studentSiteReview} from './review-workflow.js';
import {publicCommission} from './coordinator-commission.js';
import {enrollmentCode,HttpError,key,noStore,send} from './http.js';
import {adminExams,examCatalogue,examCertificateFee,studentExams} from './exams.js';
import {adminSupportMails,resendWebhook} from './support-mails.js';
import {adminPageAccess,manageEmployees,myTasks} from './employees.js';
import {companyPayouts,employeePayout,payoutAccess} from './company-payouts.js';
import {adminBroadcasts,emailPreferences} from './broadcasts.js';
import {adminLabs,labCatalogue,labPreview,labTools,studentLabs} from './labs.js';
import {labCertificateId,labDurationFields,legacyVerifiedLabMinutes,saveVerifiedLabMinutes} from './lab-certificates.js';
import {internshipBundleFee} from './promos.js';
import {ownerPortfolio,portfolioEnabled,publicPortfolio} from './portfolio.js';
import {portfolioPaidProduct,portfolioVisibility} from './portfolio-policy.js';

export function createApp(){
  const app=express();
  app.disable('x-powered-by');
  app.set('trust proxy',config.TRUST_PROXY_HOPS);
  app.use(helmet({crossOriginResourcePolicy:{policy:'same-site'}}));
  app.get('/health',rateLimit({...limitOptions,limit:60}),(_req,res)=>{
    const revision=process.env.RENDER_GIT_COMMIT;
    if(revision&&/^[a-f0-9]{40}$/.test(revision))res.set('X-DInterns-Revision',revision);
    const ready=mongoose.connection.readyState===1;
    res.status(ready?200:503).json({status:ready?'ok':'unavailable'});
  });
  app.post('/api/payments/webhook',rateLimit({...limitOptions,limit:240}),express.raw({type:'application/json',limit:'128kb'}),webhook);
  const payuLimiter=rateLimit({...limitOptions,windowMs:60_000,limit:240});
  const payuForm=express.urlencoded({extended:false,limit:'32kb',parameterLimit:80});
  app.post('/api/payments/payu/return',payuLimiter,payuForm,payuReturn);
  app.post('/api/payments/payu/webhook',payuLimiter,payuForm,express.json({limit:'32kb'}),payuWebhook);
  app.post('/api/webhooks/resend',rateLimit({...limitOptions,limit:240}),express.raw({type:'application/json',limit:'256kb'}),resendWebhook);
  app.use('/api',cors({
    origin:(origin,callback)=>callback(null,origin===config.FRONTEND_URL),credentials:true,
    exposedHeaders:['Retry-After','RateLimit','RateLimit-Policy'],allowedHeaders:['Content-Type','X-DInterns'],methods:['GET','POST','PATCH','DELETE','OPTIONS'],maxAge:600,
  }));
  app.use('/api',rateLimit({...limitOptions,
    windowMs:60_000,limit:config.NODE_ENV==='test'?2000:600,
    // Sign-in has its own traffic and account limits.
    skip:req=>req.method==='POST'&&/^\/auth\/login\/?$/i.test(req.path),
  }));
  app.use('/api',(req,res,next)=>{
    if(!['GET','HEAD','OPTIONS'].includes(req.method)&&(req.get('Origin')!==config.FRONTEND_URL||req.get('X-DInterns')!=='web')){
      return next(new HttpError(403,'The request origin could not be verified'));
    }
    next();
  });
  app.use(['/api/student/virtual-labs','/api/admin/virtual-labs'],express.json({limit:'640kb'}));
  app.use('/api/admin/notification-recipients/send',express.json({limit:'320kb'}));
  app.use(express.json({limit:'64kb'}),cookieParser());
  app.use('/api',maintenanceGate);
  app.use('/api/updates',publicUpdates);
  app.use('/api/linkedin',auth,role('student','coordinator'),linkedin);
  app.use('/api/lab-preview',labPreview);
  app.use('/api/lab-tools',auth,role('student','coordinator','admin'),labTools);
  app.use('/api/virtual-labs',labCatalogue);
  app.use('/api/auth',authentication);
  app.use('/api/contact',contactRoutes);
  app.get('/api/verify-id/:token',rateLimit({...limitOptions,windowMs:60_000,limit:30}),async(req,res)=>{
    noStore(res);
    send(res,await verifyIdentity(String(req.params.token)));
  });
  app.get('/api/community-counts',async(_req,res)=>{
    noStore(res);
    send(res,await communityCounts());
  });
  app.use('/api/internships',publicDomains);
  app.use('/api/examinations',examCatalogue);
  if(portfolioEnabled){
    app.use('/api/portfolios',publicPortfolio);
    app.use('/api/student/portfolio',auth,role('student','coordinator'),ownerPortfolio);
  }
  app.post('/api/certificates/verify',rateLimit({...limitOptions,windowMs:60_000,limit:12}),async(req,res)=>{
    noStore(res);
    const {id}=z.object({id:z.union([enrollmentCode,z.string().trim().toUpperCase().regex(/^DI\/EXAM\/[A-F0-9]{16}$/),z.string().trim().toUpperCase().regex(labCertificateId)])}).strict().parse(req.body);
    if(labCertificateId.test(id)){
      const certificate=await labCertificates.findOne({certificateId:id,testMode:paymentTestMode()})
        .select('candidateName domainName certificateId issueDate durationMinutes status paymentId userId attemptId -_id').lean();
      if(!certificate)return send(res,{status:'invalid'});
      const {paymentId,userId,attemptId,durationMinutes,...publicFields}=certificate;
      if(certificate.status!=='issued'||!paymentId||!userId||!await labPayments.exists({_id:paymentId,userId,status:'paid'}))return send(res,{status:'revoked'});
      let minutes=durationMinutes;
      if(minutes===undefined&&attemptId){
        minutes=await legacyVerifiedLabMinutes(userId,attemptId,certificate.domainName).catch(()=>undefined);
        if(minutes!==undefined)minutes=await saveVerifiedLabMinutes(attemptId,minutes);
      }
      return send(res,{...publicFields,...labDurationFields(minutes),type:'virtual-lab'});
    }
    if(/^DI\/EXAM\/[A-F0-9]{16}$/.test(id)){
      const certificate=await examCertificates.findOne({certificateId:id,testMode:paymentTestMode()}).select('candidateName examName completedAt certificateId issueDate status -_id').lean();
      if(!certificate||certificate.status!=='issued')return send(res,{status:certificate?.status==='revoked'?'revoked':'invalid'});
      return send(res,{...certificate,type:'examination'});
    }
    const row=await certificates.findOne({certificateId:id}).select('candidateName domainName startDate endDate certificateId issueDate status -_id').lean();
    if(!row||row.status!=='issued')return send(res,{status:row?.status==='revoked'?'revoked':'invalid'});
    send(res,row);
  });
  app.use('/api/reviews/public',publicReviews);
  app.use('/api/coordinator-policy',publicCommission);
  app.get('/api/settings/public',async(_req,res)=>{
    noStore(res);
    const row=await publicSettings.read();
    const portfoliosVisible=portfolioVisibility(row?.showPortfolios);
    const checkoutAvailable=paymentsConfigured&&!row?.maintenance?.some((feature:string)=>['site','payments'].includes(feature));
    send(res,{mailDomain:config.MAIL_DOMAIN,linkedinEnabled,maintenance:[...(row?.maintenance??[]),...(row?.virtualLabsMaintenance?['labs']:[])],siteVersion:row?.siteVersion||'',policyVersion,rulesVersion,fee:config.CERTIFICATE_FEE_PAISE,internshipBundleFee,examCertificateFee,paymentsConfigured:checkoutAvailable,promoCodesEnabled:true,reviewTime:row?.reviewTime||'',
      portfolioEnabled:portfoliosVisible,portfolioCheckoutEnabled:portfoliosVisible&&portfolioPaidProduct.salesEnabled});
  });
  app.use('/api/student/examinations',auth,role('student','coordinator'),studentExams);
  app.use('/api/student/virtual-labs',auth,role('student','coordinator'),studentLabs);
  app.use('/api/student/site-review',auth,role('student','coordinator'),studentSiteReview);
  app.use('/api/student',auth,role('student','coordinator'),student);
  app.use('/api/coordinator-application',auth,role('student','coordinator'),coordinatorApply);
  app.use('/api/coordinator',auth,role('coordinator'),coordinatorDashboard);
  app.get('/api/account/card',auth,async(req,res)=>send(res,await myIdentityCard(req.account)));
  app.get('/api/employee/card',auth,role('employee'),async(req,res)=>{
    noStore(res);
    send(res,await identityQr(req.account._id));
  });
  app.use('/api/employee/tasks',auth,role('employee'),myTasks);
  app.use('/api/employee/payout',auth,role('employee'),employeePayout);
  app.use('/api/email-preferences',auth,emailPreferences);
  app.use('/api/custom-mail',auth,role('admin','employee'),customMail);
  app.use('/api/admin',auth,adminPageAccess);
  app.use('/api/admin/webmail',role('admin'),webmail);
  app.use('/api/admin/updates',role('admin'),manageUpdates);
  app.get('/api/admin/users/:id/card',role('admin'),async(req,res)=>{
    noStore(res);
    send(res,await adminIdentityCard(key(req)));
  });
  app.use('/api/admin/operations',role('admin'),operations);
  app.use('/api/admin/security',role('admin'),factorRoutes);
  app.use('/api/admin/broadcast',adminBroadcasts);
  app.use('/api/admin/examinations',adminExams);
  app.use('/api/admin/virtual-labs',role('admin'),adminLabs);
  app.use('/api/admin/support-mails',adminSupportMails);
  app.use('/api/admin/employees',role('admin'),manageEmployees);
  app.use('/api/admin/payout-access',payoutAccess);
  app.use('/api/admin/company-payouts',companyPayouts);
  app.use('/api/admin',admin);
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
