import type {Request,Response} from 'express';
import {rateLimit} from 'express-rate-limit';

export function tooManyRequests(_req:Request,res:Response){
  const retryAfterSeconds=Number(res.getHeader('Retry-After'));
  res.set('Cache-Control','no-store').status(429).json({
    error:{message:'Too many requests. Please try again later.',retryAfterSeconds},
  });
}

export const limitOptions={windowMs:60_000,standardHeaders:'draft-8',legacyHeaders:false,handler:tooManyRequests} as const;
export const perAccount=(req:Request)=>String(req.account._id);

// Fixed buckets across resource IDs. Never use a client-provided path, query or ID as a store key.
function bucket(req:Request):[string,number]{
  const path=req.originalUrl.split('?')[0]!.toLowerCase().replace(/\/+$/,'');
  if(req.method==='GET'||req.method==='HEAD'){
    if(/\/(card|tasks|offer-letter|certificate|recommendation-letter|pdf|download)$/.test(path))return ['documents',30];
    return ['read',180];
  }
  if(path.endsWith('/reissue'))return ['reissue',12];
  if(path.startsWith('/api/payments/')){
    if(path.endsWith('/promo/quote'))return ['promo',12];
    const order=path.match(/^\/api\/payments\/(exam|date-edit|portfolio|virtual-lab)\/order$/);
    if(order)return ['checkout-'+order[1],10];
    if(path.endsWith('order'))return ['checkout',10];
    return ['payment-status',40];
  }
  if(path==='/api/admin/broadcast')return ['broadcast',6];
  if(path==='/api/admin/send-mail/draft')return ['draft',10];
  if(/^\/api\/admin\/(send-mail(\/batch)?|announcements|notification-recipients\/send)$/.test(path))return ['dispatch',20];
  if(path.endsWith('/reset-password')||path.endsWith('/transfer-manager'))return ['security',6];
  if(path.includes('/pay/')||path.endsWith('/payout')||path.endsWith('/close'))return ['payout',30];
  if(path==='/api/support/tickets')return ['tickets',5];
  if(/\/(reply|reopen|messages)$/.test(path))return ['messages',20];
  if(req.is('multipart/form-data'))return ['upload',15];
  if(path==='/api/lab-tools/request'||/\/virtual-labs\/[^/]+\/(checks|run)$/.test(path))return ['lab-tools',24];
  if(/^\/api\/student\/.*\/(submit|submissions)$/.test(path))return ['submit',10];
  if(path==='/api/student/applications'||path==='/api/coordinator-application'||path.endsWith('/reapply'))return ['apply',15];
  if(path==='/api/student/profile')return ['profile',10];
  // Allow frequent saves and exam answers independently of expensive actions.
  return ['write',120];
}

export const accountTraffic=rateLimit({
  ...limitOptions,
  keyGenerator:req=>bucket(req)[0]+':'+perAccount(req),
  limit:req=>bucket(req)[1],
});
