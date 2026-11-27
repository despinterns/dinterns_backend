import {randomBytes,randomUUID} from 'node:crypto';
import {Router,type Request,type Response} from 'express';
import {z} from 'zod';
import {config,paymentsConfigured} from './config.js';
import {payments,paymentEvents,certificateDatePayments,enrollments,certificates,certificateVersions,examAttempts,examCertificates,examPayments,transaction} from './models.js';
import {audit,date,duplicate,ensure,equal,hmac,key,notify,oid,send} from './http.js';
import {stages,tracking} from './workflow.js';
import {creditReferral,paymentTestMode,reverseReferral} from './coordinators.js';
import {certificateDateFeePaise,editableCertificate,reviseCertificate,sameDate,validateCertificateDates} from './certificate-edits.js';
import {examCertificateFee} from './exams.js';
import {paymentAmount,queueMail} from './email.js';

type GatewayPayment={id:string;order_id:string;amount:number;currency:string;status:string;amount_refunded?:number};
type GatewayOrder={id:string;amount:number;currency:string;status:string;receipt:string};
type LocalPayment=Record<string,any>;
async function paymentEmail(row:LocalPayment,payment:GatewayPayment,description:string,href:string){
  await queueMail(row.userId,'payments',row.testMode?'DInterns test payment confirmation':'DInterns payment confirmation',{
    lines:[row.testMode?'A Razorpay test payment was verified. No money was charged.':'We have received your payment.',
      description+' ? '+paymentAmount(payment.amount),'Payment reference: '+payment.id],href,action:'View Details',
  });
}
async function gateway<T>(path:string,data?:object):Promise<T>{
  ensure(paymentsConfigured,503,'Certificate payments are unavailable until Razorpay is configured');
  const authorization='Basic '+Buffer.from(config.RAZORPAY_KEY_ID+':'+config.RAZORPAY_KEY_SECRET).toString('base64');
  const response=await fetch('https://api.razorpay.com/v1'+path,{
    method:data?'POST':'GET',headers:{Authorization:authorization,'Content-Type':'application/json'},
    body:data?JSON.stringify(data):undefined,redirect:'error',signal:AbortSignal.timeout(15000),
  }).catch(()=>null);
  ensure(response?.ok,502,'The payment gateway is temporarily unavailable. Please try again');
  return await response.json() as T;
}
function compatible(row:LocalPayment,gatewayPayment:GatewayPayment){
  ensure(gatewayPayment.order_id===row.gatewayOrderId&&gatewayPayment.amount===row.amountInPaise&&gatewayPayment.currency===row.currency,409,'Payment details do not match the order');
}
async function settle(row:LocalPayment,result:GatewayPayment,eventId:string,actorId?:string){
  compatible(row,result);
  try{
    await transaction(async()=>{
      const current=await payments.findById(row._id);
      ensure(current,404,'Payment record not found');
      if(await paymentEvents.exists({eventId}))return;
      await paymentEvents.create({eventId,paymentId:row._id,type:result.status});
      if(current.status==='refunded')return;
      const refundAmount=result.amount_refunded??(result.status==='refunded'?row.amountInPaise:0);
      if(refundAmount>(current.refundAmount??0)&&(!current.gatewayPaymentId||current.gatewayPaymentId===result.id)){
        const full=result.status==='refunded'||refundAmount>=row.amountInPaise;
        await payments.updateOne({_id:row._id},{$set:{gatewayPaymentId:result.id,refundedAt:new Date(),refundAmount,...(full?{status:'refunded'}:{})}});
        await audit(actorId??row.userId,'payment.refund',row._id,{gatewayPaymentId:result.id,refundAmount});
        if(full){
          await reverseReferral(current);
          await enrollments.updateOne({_id:row.enrollmentId},{$set:{certificatePaymentStatus:'refunded',certificateStatus:'revoked'}});
          const certificate=await certificates.findOneAndUpdate({enrollmentId:row.enrollmentId,status:'issued'},{$set:{status:'revoked',revokedAt:new Date(),revocationReason:'Payment refunded'}},{new:true});
          if(certificate) await certificateVersions.updateOne({enrollmentId:row.enrollmentId,documentVersion:certificate.documentVersion},{$set:{status:'revoked',revokedAt:certificate.revokedAt,revocationReason:certificate.revocationReason}});
          await notify(row.userId,'Certificate payment refunded','Open your internship tracker for payment details.',tracking(row.enrollmentId));
          return;
        }
      }
      if(current.status==='paid')return;
      if(result.status==='captured'){
        const changed=await enrollments.updateOne({_id:row.enrollmentId,internshipStatus:stages.payment,submissionStatus:'approved'},{$set:{internshipStatus:stages.review,certificatePaymentStatus:'paid'}});
        ensure(changed.modifiedCount,409,'This enrollment is not eligible for payment');
        await payments.updateOne({_id:row._id},{$set:{gatewayPaymentId:result.id,status:'paid',verifiedAt:new Date()}});
        await creditReferral(current);
        await notify(row.userId,'Payment successful','Your certificate is unlocked. Submit your internship review to access it.',tracking(row.enrollmentId));
        await paymentEmail(row,result,'Internship certificate for '+row.domainName,tracking(row.enrollmentId));
        await audit(actorId??row.userId,'payment.reconcile',row._id,{gatewayPaymentId:result.id});
      }else if(result.status==='failed'&&current.status!=='failed'){
        await payments.updateOne({_id:row._id},{$set:{status:'failed'}});
        await notify(row.userId,'Payment failed','You may retry using the existing order.',tracking(row.enrollmentId));
      }else if(result.status==='authorized'){
        await payments.updateOne({_id:row._id},{$set:{status:'pending'}});
      }
    });
  }catch(error){if(!duplicate(error,'eventId'))throw error;}
}
async function reconcile(row:LocalPayment,actorId?:string){
  if(!row.gatewayOrderId)return;
  const path='/orders/'+row.gatewayOrderId+'/payments';
  const {items}=await gateway<{items:GatewayPayment[]}>(path);
  const selected=items.find(item=>item.id===row.gatewayPaymentId)
    ?? items.find(item=>item.status==='captured'||item.status==='refunded')
    ?? items.find(item=>item.status==='authorized')??items[0];
  if(selected) await paymentSettlement(row)(row,selected,'gateway:'+selected.id+':'+selected.status+':'+(selected.amount_refunded??0),actorId);
}
const paymentSettlement=(row:LocalPayment)=>row.examId?settleExamPayment:row.certificateRecordId?settleDateEdit:settle;
export function paymentView(row:LocalPayment){
  const {_id,enrollmentId,amountInPaise,currency,status,verifiedAt,refundAmount,refundedAt}=row;
  return {_id,enrollmentId,amountInPaise,currency,status,verifiedAt,refundAmount,refundedAt};
}
async function reserveGatewayOrder(row:LocalPayment,collection:typeof payments){
  if(!row.gatewayOrderId){
    const leaseToken=randomUUID(),now=new Date();
    const lock=await collection.findOneAndUpdate({_id:row._id,gatewayOrderId:{$exists:false},$or:[{lease:{$exists:false}},{lease:{$lte:now}}]},{$set:{lease:new Date(Date.now()+60_000),leaseToken}});
    ensure(lock,409,'An order is being created. Retry shortly');
    const receipt='di_'+String(row._id);
    let existing:GatewayOrder|undefined;
    if(lock.orderAttemptAt){
      const timestamp=Math.floor(new Date(lock.orderAttemptAt).getTime()/1000);
      const {items}=await gateway<{items:GatewayOrder[]}>('/orders?count=100&from='+(timestamp-15)+'&to='+(timestamp+90));
      existing=items.find(item=>item.receipt===receipt);
      ensure(existing||items.length<100,503,'The previous order needs manual reconciliation');
    }
    if(!existing){
      const attempt=await collection.updateOne({_id:row._id,leaseToken,lease:{$gt:new Date()}},{$set:{orderAttemptAt:new Date()}});
      ensure(attempt.modifiedCount,409,'Another request is handling this order');
    }
    const order=existing??await gateway<GatewayOrder>('/orders',{
      amount:row.amountInPaise,currency:row.currency,receipt,notes:row.examId?{examId:String(row.examId)}:{enrollmentId:String(row.enrollmentId)},
    });
    ensure(order.amount===row.amountInPaise&&order.currency===row.currency,502,'Gateway returned an unexpected order amount');
    const registered=await collection.findOneAndUpdate({_id:row._id,leaseToken},{$set:{gatewayOrderId:order.id,status:'pending'},$unset:{lease:1,leaseToken:1}},{new:true});
    ensure(registered,409,'Order processing changed. Refresh and try again');
    return registered;
  }
  return row;
}
export const paymentRoutes=Router();
paymentRoutes.post('/create-order',async(req,res)=>{
  const {enrollmentId}=z.object({enrollmentId:oid}).strict().parse(req.body);
  ensure(paymentsConfigured,503,'Certificate payments are unavailable until Razorpay is configured');
  const enrollment=await enrollments.findOne({_id:enrollmentId,userId:req.account._id});
  ensure(enrollment,404,'Internship enrollment not found');
  ensure(enrollment.internshipStatus===stages.payment&&enrollment.submissionStatus==='approved',409,'This internship is not eligible for payment');
  let row;
  try{
    row=await payments.findOneAndUpdate({enrollmentId},{$setOnInsert:{
      userId:req.account._id,studentInternshipId:enrollment.studentInternshipId,candidateName:enrollment.applicationDetails.fullName,
      domainName:enrollment.domainName,amountInPaise:config.CERTIFICATE_FEE_PAISE,currency:'INR',status:'created',testMode:paymentTestMode(),
    }},{upsert:true,new:true});
  }catch(error){if(!duplicate(error,'enrollmentId'))throw error;row=await payments.findOne({enrollmentId});}
  ensure(row,503,'The payment order could not be reserved');
  if(row.gatewayOrderId){await reconcile(row,req.account._id);row=await payments.findById(row._id);}
  ensure(row&&!['paid','refunded'].includes(row.status),409,'Payment has already been processed. Refresh your tracker');
  row=await reserveGatewayOrder(row,payments);
  send(res,{...paymentView(row),orderId:row.gatewayOrderId,keyId:config.RAZORPAY_KEY_ID});
});
const callback=z.object({paymentId:oid,razorpay_order_id:z.string().regex(/^order_[a-zA-Z\d]+$/),razorpay_payment_id:z.string().regex(/^pay_[a-zA-Z\d]+$/),razorpay_signature:z.string().regex(/^[a-f\d]{64}$/)}).strict();
const dateEditRequest=z.object({enrollmentId:oid,startDate:date,endDate:date}).strict();

async function settleDateEdit(row:LocalPayment,result:GatewayPayment,eventId:string,actorId?:string){
  compatible(row,result);
  try{
    await transaction(async()=>{
      const current=await certificateDatePayments.findById(row._id);
      ensure(current,404,'Certificate date payment not found');
      if(await paymentEvents.exists({eventId}))return;
      await paymentEvents.create({eventId,paymentId:row._id,type:result.status});
      if(current.status==='refunded')return;
      if(result.status==='refunded'||(result.amount_refunded??0)>=row.amountInPaise){
        await certificateDatePayments.updateOne({_id:row._id},{$set:{status:'refunded',active:false,gatewayPaymentId:result.id}});
        await audit(actorId??row.userId,'certificate.date_edit_refund',row._id);
        return;
      }
      if(['paid','needs_review'].includes(current.status))return;
      if(result.status!=='captured'){
        if(result.status==='failed')await certificateDatePayments.updateOne({_id:row._id},{$set:{status:'failed'}});
        return;
      }
      const certificate=await certificates.findOne({_id:row.certificateRecordId,userId:row.userId,status:'issued',
        startDate:row.previousStartDate,endDate:row.previousEndDate});
      const eligible=certificate&&await payments.exists({_id:certificate.paymentId,userId:row.userId,status:'paid'});
      await paymentEmail(row,result,'Certificate date correction',tracking(row.enrollmentId));
      if(certificate&&eligible){
        await reviseCertificate(certificate,{startDate:row.startDate,endDate:row.endDate},'Student paid date correction',result.id);
      }else{
        await notify(row.userId,'Certificate date correction needs review','Your payment was received. Contact support to resolve the certificate update.',tracking(row.enrollmentId));
      }
      await certificateDatePayments.updateOne({_id:row._id},{$set:{
        status:eligible?'paid':'needs_review',active:!eligible,gatewayPaymentId:result.id,verifiedAt:new Date(),
      }});
    });
  }catch(error){if(!duplicate(error,'eventId'))throw error;}
}

function dateEditView(row:LocalPayment){
  return {...paymentView(row),startDate:row.startDate,endDate:row.endDate,orderId:row.gatewayOrderId};
}

paymentRoutes.get('/date-edit/:id',async(req,res)=>{
  const row=await certificateDatePayments.findOne({enrollmentId:key(req),userId:req.account._id}).sort({_id:-1});
  send(res,row?dateEditView(row):null);
});

paymentRoutes.post('/date-edit/order',async(req,res)=>{
  ensure(paymentsConfigured,503,'Certificate payments are unavailable until Razorpay is configured');
  const input=dateEditRequest.parse(req.body);
  const owner=req.account._id;
  const filter={enrollmentId:input.enrollmentId,userId:owner,active:true};
  let row=await certificateDatePayments.findOne(filter);
  if(row?.gatewayOrderId){
    ensure(row.testMode===paymentTestMode(),409,'The existing order uses a different payment mode');
    await reconcile(row,owner);
    row=await certificateDatePayments.findById(row._id);
    if(row&&['paid','needs_review'].includes(row.status))return send(res,dateEditView(row));
    if(row?.status==='refunded')row=null;
  }
  if(!row){
    try{
      row=await transaction(async()=>{
        const pending=await certificateDatePayments.findOne(filter);
        if(pending)return pending;
        const certificate=await editableCertificate(input.enrollmentId,owner);
        validateCertificateDates(input.startDate,input.endDate);
        ensure(!sameDate(certificate.startDate,input.startDate)||!sameDate(certificate.endDate,input.endDate),400,'Choose a different date range');
        await certificates.updateOne({_id:certificate._id},{$set:{updatedAt:new Date()}},{timestamps:false});
        return await certificateDatePayments.create({
          ...input,userId:owner,certificateRecordId:certificate._id,active:true,
          previousStartDate:certificate.startDate,previousEndDate:certificate.endDate,
          amountInPaise:certificateDateFeePaise,currency:'INR',status:'created',testMode:paymentTestMode(),
        });
      });
    }catch(error){if(!duplicate(error,'enrollmentId'))throw error;row=await certificateDatePayments.findOne(filter);}
  }
  ensure(row,409,'The date correction changed. Refresh and try again');
  ensure(row.testMode===paymentTestMode(),409,'The existing order uses a different payment mode');
  ensure(sameDate(row.startDate,input.startDate)&&sameDate(row.endDate,input.endDate),409,'Resume the pending date correction using its saved dates');
  const current=await editableCertificate(input.enrollmentId,owner);
  ensure(sameDate(current.startDate,row.previousStartDate)&&sameDate(current.endDate,row.previousEndDate),409,'The certificate dates changed. Contact support about the pending date correction.');
  const order=await reserveGatewayOrder(row,certificateDatePayments);
  send(res,{...dateEditView(order),keyId:config.RAZORPAY_KEY_ID});
});

paymentRoutes.post('/date-edit/verify',async(req,res)=>{
  const input=callback.parse(req.body);
  const row=await certificateDatePayments.findOne({_id:input.paymentId,userId:req.account._id});
  ensure(row,404,'Certificate date payment not found');
  ensure(row.gatewayOrderId===input.razorpay_order_id&&equal(input.razorpay_signature,hmac(config.RAZORPAY_KEY_SECRET,row.gatewayOrderId+'|'+input.razorpay_payment_id)),400,'Payment signature could not be verified');
  const payment=await gateway<GatewayPayment>('/payments/'+input.razorpay_payment_id);
  await settleDateEdit(row,payment,'gateway:'+payment.id+':'+payment.status+':'+(payment.amount_refunded??0),req.account._id);
  send(res,dateEditView((await certificateDatePayments.findById(row._id))!));
});

paymentRoutes.post('/date-edit/:id/reconcile',async(req,res)=>{
  const row=await certificateDatePayments.findOne({_id:key(req),userId:req.account._id});
  ensure(row,404,'Certificate date payment not found');
  await reconcile(row,req.account._id);
  send(res,dateEditView((await certificateDatePayments.findById(row._id))!));
});

async function settleExamPayment(row:LocalPayment,result:GatewayPayment,eventId:string,actorId?:string){
  compatible(row,result);
  try{
    await transaction(async()=>{
      const current=await examPayments.findById(row._id);
      ensure(current,404,'Exam payment not found');
      if(current.status==='refunded'||await paymentEvents.exists({eventId}))return;
      await paymentEvents.create({eventId,paymentId:row._id,type:result.status});
      if(current.gatewayPaymentId&&result.id!==current.gatewayPaymentId)return;
      if(result.status==='refunded'||(result.amount_refunded??0)>=row.amountInPaise){
        await examPayments.updateOne({_id:row._id},{$set:{status:'refunded',active:false,gatewayPaymentId:result.id}});
        await examCertificates.updateOne({paymentId:row._id},{$set:{status:'revoked'}});
        await audit(actorId??row.userId,'exam.payment_refund',row._id);
        return;
      }
      if(current.status==='paid')return;
      if(result.status==='failed'||result.status==='authorized'){
        await examPayments.updateOne({_id:row._id},{$set:{status:result.status==='failed'?'failed':'pending'}});
        return;
      }
      if(result.status!=='captured')return;
      const attempt=await examAttempts.findOne({_id:row.attemptId,userId:row.userId,examId:row.examId,passed:true,active:false});
      ensure(attempt,409,'A passing attempt is required');
      const issueDate=new Date();
      const certificate=await examCertificates.create({
        userId:row.userId,attemptId:row.attemptId,examId:row.examId,examName:row.examName,candidateName:row.candidateName,testMode:row.testMode,
        status:'issued',certificateId:'DI/EXAM/'+randomBytes(8).toString('hex').toUpperCase(),paymentId:row._id,
        completedAt:attempt.submittedAt,issueDate,
      });
      await examPayments.updateOne({_id:row._id},{$set:{status:'paid',verifiedAt:issueDate,gatewayPaymentId:result.id}});
      await notify(row.userId,'Examination certificate available','Your '+row.examName+' certificate is ready to download.','/skill-certification');
      await paymentEmail(row,result,'Examination certificate for '+row.examName,'/skill-certification');
      await queueMail(row.userId,'certificates',row.testMode?'Your DInterns test examination certificate is ready':'Your examination certificate is ready',{
        lines:['Your '+row.examName+' examination certificate is available.','Certificate ID: '+certificate.certificateId],href:'/skill-certification',action:'View Skill Certification',
      });
      await audit(actorId??row.userId,'exam.certificate_issue',certificate._id,{paymentId:row._id});
    });
  }catch(error){if(!duplicate(error,'eventId'))throw error;}
}

paymentRoutes.post('/exam/order',async(req,res)=>{
  ensure(paymentsConfigured,503,'Certificate payments are unavailable until Razorpay is configured');
  const {examId}=z.object({examId:oid}).strict().parse(req.body);
  const userId=req.account._id,testMode=paymentTestMode();
  const attempt=await examAttempts.findOne({examId,userId,passed:true,active:false}).sort({_id:-1});
  ensure(attempt,409,'Pass this exam to unlock a certificate');
  const filter={examId,userId,testMode,active:true};
  let row;
  try{
    row=await examPayments.findOneAndUpdate(filter,{$setOnInsert:{
      attemptId:attempt._id,examName:attempt.examName,candidateName:req.account.fullName,
      amountInPaise:examCertificateFee,currency:'INR',status:'created',
    }},{upsert:true,new:true});
  }catch(error){if(!duplicate(error,'active'))throw error;row=await examPayments.findOne(filter);}
  ensure(row,409,'Payment changed. Please try again');
  if(row.gatewayOrderId&&row.status!=='paid'){
    await reconcile(row,userId);
    row=await examPayments.findById(row._id);
  }
  ensure(row&&row.status!=='refunded',409,'This payment was refunded. Start a new payment');
  if(row.status!=='paid')row=await reserveGatewayOrder(row,examPayments);
  send(res,{...paymentView(row),orderId:row.gatewayOrderId,keyId:config.RAZORPAY_KEY_ID});
});

paymentRoutes.post('/exam/verify',async(req,res)=>{
  const input=callback.parse(req.body);
  const row=await examPayments.findOne({_id:input.paymentId,userId:req.account._id,testMode:paymentTestMode()});
  ensure(row,404,'Exam payment not found');
  ensure(row.gatewayOrderId===input.razorpay_order_id&&equal(input.razorpay_signature,hmac(config.RAZORPAY_KEY_SECRET,row.gatewayOrderId+'|'+input.razorpay_payment_id)),400,'Payment signature could not be verified');
  const payment=await gateway<GatewayPayment>('/payments/'+input.razorpay_payment_id);
  await settleExamPayment(row,payment,'gateway:'+payment.id+':'+payment.status+':'+(payment.amount_refunded??0),req.account._id);
  send(res,paymentView((await examPayments.findById(row._id))!));
});

paymentRoutes.post('/verify',async(req,res)=>{
  const input=callback.parse(req.body);
  const row=await payments.findOne({_id:input.paymentId,userId:req.account._id});
  ensure(row,404,'Payment record not found');
  ensure(paymentsConfigured,503,'Certificate payments are unavailable');
  ensure(row.gatewayOrderId===input.razorpay_order_id&&equal(input.razorpay_signature,hmac(config.RAZORPAY_KEY_SECRET,row.gatewayOrderId+'|'+input.razorpay_payment_id)),400,'Payment signature could not be verified');
  const payment=await gateway<GatewayPayment>('/payments/'+input.razorpay_payment_id);
  await settle(row,payment,'gateway:'+payment.id+':'+payment.status+':'+(payment.amount_refunded??0),req.account._id);
  const updated=await payments.findById(row._id);
  send(res,paymentView(updated!));
});
paymentRoutes.get('/:id/status',async(req,res)=>{
  const row=await payments.findOne({_id:key(req),userId:req.account._id});
  ensure(row,404,'Payment record not found');
  send(res,paymentView(row));
});
paymentRoutes.post('/:id/reconcile',async(req,res)=>{
  const row=await payments.findOne({_id:key(req),userId:req.account._id});
  ensure(row,404,'Payment record not found');
  await reconcile(row,req.account._id);
  send(res,paymentView((await payments.findById(row._id))!));
});
export async function adminReconcile(req:Request,res:Response){
  const row=await payments.findById(key(req));
  ensure(row,404,'Payment record not found');
  await reconcile(row,req.account._id);
  await audit(req.account._id,'payment.manual_reconcile',row._id);
  send(res,await payments.findById(row._id));
}
export async function webhook(req:Request,res:Response){
  ensure(paymentsConfigured,503,'Webhook is unavailable');
  const signature=req.get('X-Razorpay-Signature');
  ensure(Buffer.isBuffer(req.body)&&signature&&equal(signature,hmac(config.RAZORPAY_WEBHOOK_SECRET,req.body)),400,'Invalid webhook signature');
  let payload;
  try{payload=JSON.parse(req.body.toString('utf8'));}catch{ensure(false,400,'Invalid webhook body');}
  const event=z.object({event:z.string(),payload:z.unknown()}).parse(payload);
  if(!['payment.captured','payment.failed','payment.authorized','refund.processed','order.paid'].includes(event.event))return send(res,{received:true});
  const paymentPayload=payload.payload?.payment?.entity;
  const paymentId=z.string().regex(/^pay_[a-zA-Z\d]+$/).safeParse(paymentPayload?.id??payload.payload?.refund?.entity?.payment_id);
  if(paymentId.success){
    const entity=z.object({id:z.string(),order_id:z.string(),amount:z.number().int(),currency:z.string(),status:z.enum(['captured','failed','authorized']),amount_refunded:z.number().int().optional()}).safeParse(paymentPayload);
    const payment=entity.success&&event.event!=='refund.processed'
      ? entity.data
      : await gateway<GatewayPayment>('/payments/'+paymentId.data);
    const correction=await certificateDatePayments.findOne({gatewayOrderId:payment.order_id});
    const row=correction??await payments.findOne({gatewayOrderId:payment.order_id})??await examPayments.findOne({gatewayOrderId:payment.order_id});
    ensure(row,503,'Waiting for order registration');
    await paymentSettlement(row)(row,payment,'gateway:'+payment.id+':'+payment.status+':'+(payment.amount_refunded??0));
  }
  send(res,{received:true});
}
