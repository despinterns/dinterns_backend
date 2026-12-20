import {randomBytes,randomUUID} from 'node:crypto';
import {Router,type Request,type Response} from 'express';
import {z} from 'zod';
import {config,paymentsConfigured,payuConfigured,razorpayConfigured} from './config.js';
import {payments,paymentEvents,certificateDatePayments,enrollments,submissions,certificates,certificateVersions,examAttempts,examCertificates,examPayments,labCertificates,labPayments,notifications,portfolioPayments,portfolios,supersededPayuPayments,transaction,users} from './models.js';
import {audit,date,duplicate,ensure,equal,hmac,HttpError,key,noStore,notify,oid,send} from './http.js';
import {internshipPaymentStage,issueCertificate,publishSubmission,submissionReceipt,stages,tracking} from './workflow.js';
import {hasSiteReview} from './review-workflow.js';
import {creditReferral,paymentTestMode,reverseReferral} from './coordinators.js';
import {certificateDateFeePaise,editableCertificate,reviseCertificate,sameDate,validateCertificateDates} from './certificate-edits.js';
import {certificateOrder,certificateProduct,internshipPlan,issueInternshipLabPromo,promoCodeInput,promoQuote,revokeInternshipLabPromo,type PromoReplacement} from './promos.js';
import {paymentAmount,queueMail} from './email.js';
import {authenticatePayuCallback,payuCheckout,payuRefundWebhook,payuTransactionId,requirePayu,verifiedPayuRefunds,verifyPayuPayment} from './payu.js';
import {payableLab,requireVirtualLabsAvailable,withLabCheckout} from './lab-storage.js';
import {portfolioPaidProduct,portfolioSiteVisible,portfolioState,type PortfolioTerm} from './portfolio-policy.js';
import {portfolioPaymentView,settlePortfolioPayment} from './portfolio-billing.js';

type GatewayPayment={id:string;order_id:string;amount:number;currency:string;status:string;amount_refunded?:number};
type GatewayOrder={id:string;amount:number;currency:string;status:string;receipt:string};
type LocalPayment=Record<string,any>;
async function paymentEmail(row:LocalPayment,payment:GatewayPayment,description:string,href:string){
  await queueMail(row.userId,'payments',row.testMode?'DInterns test payment confirmation':'DInterns payment confirmation',{
    lines:[payment.amount===0?'Your promo code covered the full fee.':row.testMode?'A test payment was verified. No money was charged.':'We have received your payment.',
      description+' ? '+paymentAmount(payment.amount),'Payment reference: '+payment.id],href,action:'View Details',
  });
}
async function gateway<T>(path:string,data?:object):Promise<T>{
  ensure(razorpayConfigured,503,'This Razorpay payment cannot be checked until its gateway is configured');
  const authorization='Basic '+Buffer.from(config.RAZORPAY_KEY_ID+':'+config.RAZORPAY_KEY_SECRET).toString('base64');
  const response=await fetch('https://api.razorpay.com/v1'+path,{
    method:data?'POST':'GET',headers:{Authorization:authorization,'Content-Type':'application/json'},
    body:data?JSON.stringify(data):undefined,redirect:'error',signal:AbortSignal.timeout(15000),
  }).catch(()=>null);
  ensure(response?.ok,502,'The payment gateway is temporarily unavailable. Please try again');
  return await response.json() as T;
}
function compatible(row:LocalPayment,gatewayPayment:GatewayPayment){
  const matchingOrder=gatewayPayment.order_id===row.gatewayOrderId||row.payuOrderIds?.includes(gatewayPayment.order_id);
  const amount=supersededAmount(row,gatewayPayment.order_id)??row.amountInPaise;
  ensure(matchingOrder&&gatewayPayment.amount===amount&&gatewayPayment.currency===row.currency,409,'Payment details do not match the order');
}
function supersededAmount(row:LocalPayment,orderId:string):number|undefined{
  return row.supersededPayuOrders?.ids.includes(orderId)?row.supersededPayuOrders.amountInPaise:undefined;
}

async function recordSupersededPayment(row:LocalPayment,payment:GatewayPayment){
  if(supersededAmount(row,payment.order_id)===undefined)return false;
  // An older checkout can still report a late capture. Record it for reconciliation without issuing twice.
  if(payment.status==='captured'){
    const saved=await supersededPayuPayments.updateOne({_id:payment.order_id},{$setOnInsert:{
      paymentId:row._id,gatewayPaymentId:payment.id,amountInPaise:payment.amount,testMode:row.testMode,
    }},{upsert:true});
    if(saved.upsertedCount){
      await audit(row.userId,'payment.superseded_capture',row._id,{orderId:payment.order_id,gatewayPaymentId:payment.id,amountInPaise:payment.amount});
      const admins=await users.find({role:'admin',accountStatus:'active'}).select('_id');
      if(admins.length)await notifications.insertMany(admins.map(admin=>({
        userId:admin._id,title:'Earlier PayU checkout needs review',
        body:paymentAmount(payment.amount)+' was captured on '+payment.order_id+' after a promo checkout replaced it.',
        href:'/admin/payments?record='+row._id,
      })));
    }
  }
  return true;
}
function isPayuOrder(id:unknown){
  return payuTransactionId.safeParse(id).success;
}
function appliesToCurrentOrder(row:LocalPayment,result:GatewayPayment){
  if(!isPayuOrder(result.order_id))return true;
  if(row.gatewayPaymentId)return row.gatewayPaymentId===result.id;
  return result.status==='captured'||row.gatewayOrderId===result.order_id;
}
async function settle(row:LocalPayment,result:GatewayPayment,eventId:string,actorId?:string){
  compatible(row,result);
  try{
    await transaction(async()=>{
      const current=await payments.findById(row._id);
      ensure(current,404,'Payment record not found');
      compatible(current,result);
      if(await recordSupersededPayment(current,result))return;
      if(await paymentEvents.exists({eventId}))return;
      await paymentEvents.create({eventId,paymentId:row._id,type:result.status});
      if(current.status==='refunded'||!appliesToCurrentOrder(current,result))return;
      const refundAmount=result.amount_refunded??(result.status==='refunded'?row.amountInPaise:0);
      if(refundAmount>(current.refundAmount??0)&&(!current.gatewayPaymentId||current.gatewayPaymentId===result.id)){
        const full=result.status==='refunded'||refundAmount>=row.amountInPaise;
        await payments.updateOne({_id:row._id},{$set:{gatewayPaymentId:result.id,refundedAt:new Date(),refundAmount,...(full?{status:'refunded'}:{})}});
        await audit(actorId??row.userId,'payment.refund',row._id,{gatewayPaymentId:result.id,refundAmount});
        if(full){
          await reverseReferral(current);
          if(current.plan==='certificate-lab')await revokeInternshipLabPromo(current._id);
          await enrollments.updateOne({_id:row.enrollmentId},{$set:{certificatePaymentStatus:'refunded',certificateStatus:'revoked'}});
          const certificate=await certificates.findOneAndUpdate({enrollmentId:row.enrollmentId,status:'issued'},{$set:{status:'revoked',revokedAt:new Date(),revocationReason:'Payment refunded'}},{new:true});
          if(certificate) await certificateVersions.updateOne({enrollmentId:row.enrollmentId,documentVersion:certificate.documentVersion},{$set:{status:'revoked',revokedAt:certificate.revokedAt,revocationReason:certificate.revocationReason}});
          await notify(row.userId,'Certificate payment refunded','Open your internship tracker for payment details.',tracking(row.enrollmentId));
          return;
        }
      }
      if(current.status==='paid')return;
      if(result.status==='captured'){
        const enrollment=await enrollments.findOne({
          _id:current.enrollmentId,userId:current.userId,certificatePaymentStatus:{$nin:['paid','refunded']},
          $or:[
            {internshipStatus:stages.payment,submissionStatus:'approved'},
            {internshipStatus:{$in:[stages.active,stages.revision,stages.expired]},
              'submissionDraft.taskLinks.0':{$exists:true},taskDocumentAccessedAt:{$exists:true}},
            {internshipStatus:{$in:[stages.active,stages.reviewing,stages.revision,stages.denied,stages.expired]},
              latestSubmissionId:{$exists:true}},
          ],
        });
        ensure(enrollment,409,'This enrollment is not eligible for payment');
        const approved=enrollment.internshipStatus===stages.payment;
        const publishLegacyDraft=!approved&&enrollment.internshipStatus!==stages.reviewing&&Boolean(enrollment.submissionDraft?.taskLinks?.length);
        await payments.updateOne({_id:row._id},{$set:{gatewayOrderId:result.order_id,gatewayPaymentId:result.id,status:'paid',verifiedAt:new Date()}});
        const labCode=await issueInternshipLabPromo(current);
        if(publishLegacyDraft){
          await publishSubmission(enrollment,enrollment.submissionDraft,current,true);
        }else{
          await enrollments.updateOne({_id:enrollment._id},{$set:{certificatePaymentStatus:'paid',...(approved?{internshipStatus:stages.review}:{})}});
          if(enrollment.latestSubmissionId)await submissions.updateOne({_id:enrollment.latestSubmissionId},{$set:{paymentReceipt:submissionReceipt(current)}});
          if(approved)await issueCertificate(enrollment,actorId??row.userId);
        }
        if(result.amount>0)await creditReferral({...current.toObject(),refundAmount:Math.max(refundAmount,current.refundAmount??0)},'internship');
        await notify(row.userId,'Payment successful',approved?'Your internship certificate is ready to download.':publishLegacyDraft?'Your tasks have been submitted for admin review.':'Your payment is recorded and will count toward your certificate after approval.',tracking(row.enrollmentId));
        if(labCode)await notify(row.userId,'Your Virtual Lab promo is ready','Your internship tracker has your personal promo for one Virtual Lab Senior unlock.',tracking(row.enrollmentId));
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
  if(row.promoId&&row.amountInPaise===0)return;
  if(isPayuOrder(row.gatewayOrderId)){
    return await reconcilePayu(row,row.gatewayOrderId,actorId);
  }
  const path='/orders/'+row.gatewayOrderId+'/payments';
  const {items}=await gateway<{items:GatewayPayment[]}>(path);
  const selected=items.find(item=>item.id===row.gatewayPaymentId)
    ?? items.find(item=>item.status==='captured'||item.status==='refunded')
    ?? items.find(item=>item.status==='authorized')??items[0];
  if(selected) await paymentSettlement(row)(row,selected,'gateway:'+selected.id+':'+selected.status+':'+(selected.amount_refunded??0),actorId);
  return selected?.status;
}
const paymentSettlement=(row:LocalPayment)=>row.portfolioId?settlePortfolioPayment:row.labAttemptId?settleLabPayment:row.examId?settleExamPayment:row.certificateRecordId?settleDateEdit:settle;
async function reconcilePayu(row:LocalPayment,transactionId:string,actorId?:string){
  ensure(row.testMode===(config.PAYU_ENV==='test'),409,'This order belongs to a different PayU environment');
  const payment=await verifyPayuPayment(transactionId);
  if(payment)await paymentSettlement(row)(row,payment,`payu:${transactionId}:${payment.status}`,actorId);
  return payment?.status;
}
async function checkedPromoReplacement(row:LocalPayment|null,code?:string):Promise<PromoReplacement|undefined>{
  if(!code||!row||row.promoId||!isPayuOrder(row.gatewayOrderId)||row.gatewayPaymentId||
    !['created','failed','pending'].includes(row.status)||row.testMode!==paymentTestMode())return;
  const orderIds=[...new Set<string>([row.gatewayOrderId,...(row.payuOrderIds??[])])];
  for(const orderId of orderIds){
    const status=await reconcilePayu(row,orderId);
    const wasPending=row.status==='pending'&&orderId===row.gatewayOrderId;
    ensure(status==='failed'||(!status&&!wasPending),409,'The previous PayU payment is processing or already paid. Check its status before applying a promo code.');
  }
  return {orderId:row.gatewayOrderId,orderIds,amountInPaise:row.amountInPaise,paymentId:String(row._id)};
}
export async function checkoutStillAuthorized(row:LocalPayment){
  if(!isPayuOrder(row.gatewayOrderId))return await reconcile(row)==='authorized';
  let authorized=false;
  for(const orderId of new Set<string>([row.gatewayOrderId,...(row.payuOrderIds??[])])){
    const status=await reconcilePayu(row,orderId);
    if(supersededAmount(row,orderId)!==undefined)continue;
    if(status==='captured')return false;
    if(status==='authorized')authorized=true;
  }
  return authorized;
}
export function paymentView(row:LocalPayment){
  const {_id,enrollmentId,amountInPaise,currency,status,verifiedAt,refundAmount,refundedAt,promoCode,originalAmountInPaise,plan,labPromoCode}=row;
  return {_id,enrollmentId,amountInPaise,currency,status,verifiedAt,refundAmount,refundedAt,promoCode,originalAmountInPaise,plan,labPromoCode};
}
async function completeFreeOrder(row:LocalPayment,collection:typeof payments,actorId:string){
  const id='promo_'+row._id;
  const registered=await collection.findOneAndUpdate({_id:row._id,promoId:row.promoId,amountInPaise:0,
    $or:[{gatewayOrderId:{$exists:false}},{gatewayOrderId:id}]},{$set:{gatewayOrderId:id}},{new:true});
  ensure(registered,409,'The checkout changed. Refresh and try again');
  await paymentSettlement(registered)(registered,{id,order_id:id,amount:0,currency:'INR',status:'captured'},id,actorId);
  const settled=await collection.findById(row._id);
  ensure(settled?.status==='paid',409,'The certificate unlock could not be completed');
  return settled;
}
async function reserveGatewayOrder(row:LocalPayment,collection:typeof payments){
  ensure(row.amountInPaise>0,409,'The checkout amount changed. Refresh and try again');
  if((payuConfigured&&!row.gatewayOrderId)||isPayuOrder(row.gatewayOrderId)){
    requirePayu();
    ensure(row.testMode===paymentTestMode(),409,'The existing order uses a different payment mode');
    if(row.gatewayOrderId&&row.status!=='failed')return row;
    const transactionId='di'+randomBytes(11).toString('hex');
    const previousOrder=row.gatewayOrderId??{$exists:false};
    const registered=await collection.findOneAndUpdate({_id:row._id,status:row.status,amountInPaise:row.amountInPaise,gatewayOrderId:previousOrder},{
      $set:{gatewayOrderId:transactionId,status:'created'},$addToSet:{payuOrderIds:transactionId},
    },{new:true});
    ensure(registered,409,'An order changed. Check the payment status and try again');
    return registered;
  }
  if(!row.gatewayOrderId){
    const leaseToken=randomUUID(),now=new Date();
    const lock=await collection.findOneAndUpdate({_id:row._id,amountInPaise:row.amountInPaise,gatewayOrderId:{$exists:false},$or:[{lease:{$exists:false}},{lease:{$lte:now}}]},{$set:{lease:new Date(Date.now()+60_000),leaseToken}});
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
      amount:row.amountInPaise,currency:row.currency,receipt,notes:row.labAttemptId?{labAttemptId:String(row.labAttemptId)}:row.examId?{examId:String(row.examId)}:{enrollmentId:String(row.enrollmentId)},
    });
    ensure(order.amount===row.amountInPaise&&order.currency===row.currency,502,'Gateway returned an unexpected order amount');
    const registered=await collection.findOneAndUpdate({_id:row._id,leaseToken},{$set:{gatewayOrderId:order.id,status:'pending'},$unset:{lease:1,leaseToken:1}},{new:true});
    ensure(registered,409,'Order processing changed. Refresh and try again');
    return registered;
  }
  return row;
}
function checkoutView(row:LocalPayment,account:Request['account']){
  if(!isPayuOrder(row.gatewayOrderId))return {orderId:row.gatewayOrderId,keyId:config.RAZORPAY_KEY_ID};
  const product=row.portfolioId?'DInterns Portfolio No Restriction':row.labAttemptId?'DInterns Virtual Lab Senior Level':row.examId?'DInterns Skill Certificate':row.certificateRecordId?'DInterns Certificate Date Edit':
    row.plan==='certificate-lab'?'DInterns Internship Certificate and Virtual Lab':'DInterns Internship Certificate';
  return {provider:'payu',orderId:row.gatewayOrderId,...(row.status==='created'?{checkout:payuCheckout(row.gatewayOrderId,row.amountInPaise,product,account)}:{})};
}
export const paymentRoutes=Router();
paymentRoutes.post('/portfolio/order',async(req,res)=>{
  noStore(res);
  ensure(await portfolioSiteVisible(),404,'Portfolio is unavailable');
  ensure(req.account.role==='student',409,'No Restriction is already included with your coordinator role');
  ensure(portfolioPaidProduct.salesEnabled,503,'PayU portfolio checkout is unavailable');
  requirePayu();
  const userId=req.account._id;
  const profile=await portfolios.findOne({userId}).lean<PortfolioTerm&{_id:unknown;slug:string}>();
  ensure(profile,404,'Activate your portfolio before upgrading');
  const state=portfolioState(profile,new Date());
  ensure(state.tier!=='paid'||state.status!=='active',409,'Your No Restriction plan is already active');
  ensure(state.tier!=='free'||state.status==='active',409,'Reactivate the Free portfolio before upgrading');
  const filter={portfolioId:profile._id,userId,testMode:config.PAYU_ENV==='test',active:true};
  let row=await portfolioPayments.findOne(filter);
  if(row?.gatewayOrderId){
    await reconcile(row,userId);
    row=await portfolioPayments.findById(row._id);
    if(row&&['paid','needs_review'].includes(row.status))return send(res,{...portfolioPaymentView(row),provider:'payu'});
  }
  if(!row?.active){
    try{
      row=await portfolioPayments.findOneAndUpdate(filter,{$setOnInsert:{
        ...filter,portfolioSlug:profile.slug,amountInPaise:portfolioPaidProduct.amountInPaise,currency:'INR',status:'created',
      }},{upsert:true,new:true});
    }catch(error){
      if(!duplicate(error))throw error;
      row=await portfolioPayments.findOne(filter);
    }
  }
  ensure(row,409,'The portfolio order changed. Refresh and try again.');
  const order=await reserveGatewayOrder(row,portfolioPayments);
  send(res,{...portfolioPaymentView(order),...checkoutView(order,req.account)});
});
paymentRoutes.post('/portfolio/:id/reconcile',async(req,res)=>{
  noStore(res);
  ensure(config.PORTFOLIO_ENABLED,404,'Portfolio is unavailable');
  const row=await portfolioPayments.findOne({_id:key(req),userId:req.account._id});
  ensure(row,404,'Portfolio payment not found');
  await reconcile(row,req.account._id);
  const current=await portfolioPayments.findById(row._id);
  ensure(current,404,'Portfolio payment not found');
  send(res,portfolioPaymentView(current));
});
paymentRoutes.post('/promo/quote',async(req,res)=>{
  const {product,referenceId,code}=z.object({product:certificateProduct,referenceId:oid,code:promoCodeInput}).strict().parse(req.body);
  const userId=req.account._id;
  if(product==='virtual-lab'){
    await requireVirtualLabsAvailable();
    await payableLab(userId,referenceId);
    const filter={userId,labAttemptId:referenceId,testMode:paymentTestMode()};
    const order=await labPayments.findOne(filter).lean();
    const replacement=await checkedPromoReplacement(order,code);
    return send(res,await promoQuote(code,product,userId,replacement?await labPayments.findOne(filter).lean():order,replacement));
  }
  if(product==='internship'){
    const eligible=await enrollments.exists({_id:referenceId,userId,...internshipPaymentStage});
    ensure(eligible,409,'This internship is not ready for payment');
    const filter={userId,enrollmentId:referenceId};
    const order=await payments.findOne(filter).lean();
    const replacement=await checkedPromoReplacement(order,code);
    return send(res,await promoQuote(code,product,userId,replacement?await payments.findOne(filter).lean():order,replacement));
  }
  const eligible=await examAttempts.exists({examId:referenceId,userId,passed:true,active:false});
  ensure(eligible,409,'Pass this exam to unlock a certificate');
  const filter={userId,examId:referenceId,testMode:paymentTestMode(),active:true};
  const order=await examPayments.findOne(filter).lean();
  const replacement=await checkedPromoReplacement(order,code);
  return send(res,await promoQuote(code,product,userId,replacement?await examPayments.findOne(filter).lean():order,replacement));
});
paymentRoutes.post('/create-order',async(req,res)=>{
  const {enrollmentId,promoCode,plan}=z.object({enrollmentId:oid,promoCode:promoCodeInput.optional(),plan:internshipPlan.optional()}).strict().parse(req.body);
  const eligibility={_id:enrollmentId,userId:req.account._id,...internshipPaymentStage};
  const enrollment=await enrollments.findOne(eligibility);
  ensure(enrollment,409,'You can unlock your certificate after your tasks are approved.');
  ensure(enrollment.startDate&&enrollment.endDate&&enrollment.latestSubmissionId&&await submissions.exists({_id:enrollment.latestSubmissionId,status:'approved'}),
    409,'Certificate requirements are incomplete. Please contact support.');
  const filter={enrollmentId};
  const current=await payments.findOne(filter);
  const selected=plan??current?.plan??'certificate';
  ensure(!current||(current.plan??'certificate')===selected,409,'This enrollment already has a checkout for a different plan. Continue with that plan.');
  const replacement=promoCode&&selected==='certificate'?await checkedPromoReplacement(current,promoCode):undefined;
  let row:LocalPayment|null=await certificateOrder(payments,filter,{
    userId:req.account._id,studentInternshipId:enrollment.studentInternshipId,candidateName:enrollment.applicationDetails.fullName,
    domainName:enrollment.domainName,currency:'INR',status:'created',testMode:paymentTestMode(),plan:selected,
  },'internship',promoCode,replacement);
  if(row.promoId&&row.amountInPaise===0)return send(res,paymentView(await completeFreeOrder(row,payments,req.account._id)));
  ensure(paymentsConfigured,503,'Certificate payments are currently unavailable');
  if(row.gatewayOrderId){await reconcile(row,req.account._id);row=await payments.findById(row._id);}
  if(row?.status==='paid')return send(res,paymentView(row));
  ensure(row&&row.status!=='refunded',409,'Payment has already been processed. Refresh your tracker');
  row=await reserveGatewayOrder(row,payments);
  ensure(await enrollments.exists(eligibility),409,'Certificate eligibility changed. Refresh your tracker.');
  send(res,{...paymentView(row),...checkoutView(row,req.account)});
});
const callback=z.object({paymentId:oid,razorpay_order_id:z.string().regex(/^order_[a-zA-Z\d]+$/),razorpay_payment_id:z.string().regex(/^pay_[a-zA-Z\d]+$/),razorpay_signature:z.string().regex(/^[a-f\d]{64}$/)}).strict();
async function settleLabPayment(row:LocalPayment,result:GatewayPayment,eventId:string,actorId?:string){
  try{
    await transaction(async()=>{
      const current=await labPayments.findById(row._id);
      ensure(current,404,'Virtual Lab payment not found');
      compatible(current,result);
      if(await recordSupersededPayment(current,result))return;
      if(current.status==='refunded'||await paymentEvents.exists({eventId}))return;
      await paymentEvents.create({eventId,paymentId:row._id,type:result.status});
      if(!appliesToCurrentOrder(current,result)||(current.gatewayPaymentId&&current.gatewayPaymentId!==result.id))return;
      const fullRefund=result.status==='refunded'||(result.amount_refunded??0)>=current.amountInPaise&&current.amountInPaise>0;
      const refundAmount=fullRefund?current.amountInPaise:result.amount_refunded??0;
      if(refundAmount>(current.refundAmount??0)){
        await labPayments.updateOne({_id:row._id},{$set:{refundAmount,refundedAt:new Date(),...(fullRefund?{status:'refunded',gatewayPaymentId:result.id}:{})}});
        if(fullRefund){
          await reverseReferral(current);
          await labCertificates.updateMany({paymentId:current._id},{$set:{status:'revoked'}});
        }
        await audit(actorId??row.userId,'lab.payment_refund',row._id,{refundAmount});
        if(fullRefund)return;
      }
      if(current.status==='paid')return;
      if(result.status==='failed'||result.status==='authorized'){
        await labPayments.updateOne({_id:row._id},{$set:{status:result.status==='failed'?'failed':'pending'}});
        return;
      }
      if(result.status!=='captured')return;
      await labPayments.updateOne({_id:row._id},{$set:{status:'paid',verifiedAt:new Date(),gatewayOrderId:result.order_id,gatewayPaymentId:result.id}});
      if(result.amount>0)await creditReferral({...current.toObject(),refundAmount:Math.max(refundAmount,current.refundAmount??0)},'virtual-lab');
      await paymentEmail(row,result,'Senior Developer access for '+row.domainName,'/student/virtual-labs');
      await notify(row.userId,'Senior payment confirmed','Payment received for '+row.domainName+'. If you switched labs before confirmation, contact support with your payment reference.','/student/virtual-labs');
      await audit(actorId??row.userId,'lab.payment',row._id,{gatewayPaymentId:result.id});
    });
  }catch(error){if(!duplicate(error,'eventId'))throw error;}
}

paymentRoutes.post('/virtual-lab/order',async(req,res)=>{
  await requireVirtualLabsAvailable();
  const {labAttemptId,promoCode}=z.object({labAttemptId:oid,promoCode:promoCodeInput.optional()}).strict().parse(req.body);
  const userId=req.account._id;
  const response=await withLabCheckout(userId,labAttemptId,async lab=>{
    const filter={labAttemptId,userId,testMode:paymentTestMode()};
    const replacement=promoCode?await checkedPromoReplacement(await labPayments.findOne(filter),promoCode):undefined;
    let row:LocalPayment|null=await certificateOrder(labPayments,filter,{candidateName:req.account.fullName,domainName:lab.definition.title,currency:'INR',status:'created'},'virtual-lab',promoCode,replacement);
    if(row.promoId&&row.amountInPaise===0)return paymentView(await completeFreeOrder(row,labPayments,userId));
    if(row.gatewayOrderId&&row.status!=='paid'){
      await reconcile(row,userId);
      row=await labPayments.findById(row._id);
    }
    ensure(row&&row.status!=='refunded',409,'This Senior payment was refunded. Contact support to reopen checkout');
    if(row.status==='paid')return paymentView(row);
    row=await reserveGatewayOrder(row,labPayments);
    return {...paymentView(row),...checkoutView(row,req.account)};
  });
  send(res,response);
});

paymentRoutes.post('/virtual-lab/verify',async(req,res)=>{
  const input=callback.parse(req.body);
  const row=await labPayments.findOne({_id:input.paymentId,userId:req.account._id,testMode:paymentTestMode()});
  ensure(row,404,'Virtual Lab payment not found');
  ensure(row.gatewayOrderId===input.razorpay_order_id&&equal(input.razorpay_signature,hmac(config.RAZORPAY_KEY_SECRET,row.gatewayOrderId+'|'+input.razorpay_payment_id)),400,'Payment signature could not be verified');
  const result=await gateway<GatewayPayment>('/payments/'+input.razorpay_payment_id);
  await settleLabPayment(row,result,'gateway:'+result.id+':'+result.status+':'+(result.amount_refunded??0),req.account._id);
  send(res,paymentView((await labPayments.findById(row._id))!));
});

paymentRoutes.post('/virtual-lab/:id/reconcile',async(req,res)=>{
  const row=await labPayments.findOne({_id:key(req),userId:req.account._id,testMode:paymentTestMode()});
  ensure(row,404,'Virtual Lab payment not found');
  await reconcile(row,req.account._id);
  send(res,paymentView((await labPayments.findById(row._id))!));
});
const dateEditRequest=z.object({enrollmentId:oid,startDate:date,endDate:date}).strict();

async function settleDateEdit(row:LocalPayment,result:GatewayPayment,eventId:string,actorId?:string){
  compatible(row,result);
  try{
    await transaction(async()=>{
      const current=await certificateDatePayments.findById(row._id);
      ensure(current,404,'Certificate date payment not found');
      if(await paymentEvents.exists({eventId}))return;
      await paymentEvents.create({eventId,paymentId:row._id,type:result.status});
      if(current.status==='refunded'||!appliesToCurrentOrder(current,result))return;
      const fullRefund=result.status==='refunded'||(result.amount_refunded??0)>=row.amountInPaise;
      const refundAmount=fullRefund?row.amountInPaise:result.amount_refunded??0;
      if(refundAmount>(current.refundAmount??0)&&(!current.gatewayPaymentId||current.gatewayPaymentId===result.id)){
        await certificateDatePayments.updateOne({_id:row._id},{$set:{refundedAt:new Date(),refundAmount,
          ...(fullRefund?{status:'refunded',active:false,gatewayPaymentId:result.id}:{})}});
        await audit(actorId??row.userId,'certificate.date_edit_refund',row._id,{refundAmount});
        if(fullRefund)return;
      }
      if(['paid','needs_review'].includes(current.status))return;
      if(result.status!=='captured'){
        if(result.status==='failed')await certificateDatePayments.updateOne({_id:row._id},{$set:{status:'failed'}});
        if(result.status==='authorized'&&isPayuOrder(result.order_id))await certificateDatePayments.updateOne({_id:row._id},{$set:{status:'pending'}});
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
        status:eligible?'paid':'needs_review',active:!eligible,gatewayOrderId:result.order_id,gatewayPaymentId:result.id,verifiedAt:new Date(),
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
  ensure(paymentsConfigured,503,'Certificate payments are currently unavailable');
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
  send(res,{...dateEditView(order),...checkoutView(order,req.account)});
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
      compatible(current,result);
      if(await recordSupersededPayment(current,result))return;
      if(current.status==='refunded'||await paymentEvents.exists({eventId}))return;
      await paymentEvents.create({eventId,paymentId:row._id,type:result.status});
      if((current.gatewayPaymentId&&result.id!==current.gatewayPaymentId)||!appliesToCurrentOrder(current,result))return;
      const fullRefund=result.status==='refunded'||(result.amount_refunded??0)>=row.amountInPaise;
      const refundAmount=fullRefund?row.amountInPaise:result.amount_refunded??0;
      if(refundAmount>(current.refundAmount??0)){
        await examPayments.updateOne({_id:row._id},{$set:{refundedAt:new Date(),refundAmount,
          ...(fullRefund?{status:'refunded',active:false,gatewayPaymentId:result.id}:{})}});
        await audit(actorId??row.userId,'exam.payment_refund',row._id,{refundAmount});
        if(fullRefund){
          await reverseReferral(current);
          await examCertificates.updateOne({paymentId:row._id},{$set:{status:'revoked'}});
          return;
        }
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
        completedAt:attempt.submittedAt,issueDate,requiresSiteReview:true,
      });
      await examPayments.updateOne({_id:row._id},{$set:{status:'paid',verifiedAt:issueDate,gatewayOrderId:result.order_id,gatewayPaymentId:result.id}});
      if(result.amount>0)await creditReferral({...current.toObject(),refundAmount:Math.max(refundAmount,current.refundAmount??0)},'skill');
      const reviewed=await hasSiteReview(row.userId);
      await notify(row.userId,'Examination certificate unlocked',reviewed?'Your '+row.examName+' certificate is ready to download.':'Submit a DInterns site review to download your certificate.','/skill-certification');
      await paymentEmail(row,result,'Examination certificate for '+row.examName,'/skill-certification');
      await queueMail(row.userId,'certificates',(row.testMode?'Your DInterns test examination certificate':'Your examination certificate')+(reviewed?' is ready':' is unlocked'),{
        lines:[reviewed?'Your '+row.examName+' examination certificate is available.':'Your '+row.examName+' certificate is unlocked. Submit a DInterns site review to download it.','Certificate ID: '+certificate.certificateId],href:'/skill-certification',action:'View Skill Certification',
      });
      await audit(actorId??row.userId,'exam.certificate_issue',certificate._id,{paymentId:row._id});
    });
  }catch(error){if(!duplicate(error,'eventId'))throw error;}
}

paymentRoutes.post('/exam/order',async(req,res)=>{
  const {examId,promoCode}=z.object({examId:oid,promoCode:promoCodeInput.optional()}).strict().parse(req.body);
  const userId=req.account._id,testMode=paymentTestMode();
  const attempt=await examAttempts.findOne({examId,userId,passed:true,active:false}).sort({_id:-1});
  ensure(attempt,409,'Pass this exam to unlock a certificate');
  const filter={examId,userId,testMode,active:true};
  const replacement=promoCode?await checkedPromoReplacement(await examPayments.findOne(filter),promoCode):undefined;
  let row:LocalPayment|null=await certificateOrder(examPayments,filter,{
    attemptId:attempt._id,examName:attempt.examName,candidateName:req.account.fullName,currency:'INR',status:'created',
  },'skill',promoCode,replacement);
  if(row.promoId&&row.amountInPaise===0)return send(res,paymentView(await completeFreeOrder(row,examPayments,userId)));
  ensure(paymentsConfigured||row.status==='paid',503,'Certificate payments are currently unavailable');
  if(row.gatewayOrderId&&row.status!=='paid'){
    await reconcile(row,userId);
    row=await examPayments.findById(row._id);
  }
  ensure(row&&row.status!=='refunded',409,'This payment was refunded. Start a new payment');
  if(row.status!=='paid')row=await reserveGatewayOrder(row,examPayments);
  send(res,{...paymentView(row),...checkoutView(row,req.account)});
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

paymentRoutes.post('/exam/:id/reconcile',async(req,res)=>{
  const row=await examPayments.findOne({_id:key(req),userId:req.account._id,testMode:paymentTestMode()});
  ensure(row,404,'Exam payment not found');
  await reconcile(row,req.account._id);
  send(res,paymentView((await examPayments.findById(row._id))!));
});

paymentRoutes.post('/verify',async(req,res)=>{
  const input=callback.parse(req.body);
  const row=await payments.findOne({_id:input.paymentId,userId:req.account._id});
  ensure(row,404,'Payment record not found');
  ensure(razorpayConfigured,503,'Certificate payments are unavailable');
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
  const id=key(req);
  for(const collection of [payments,examPayments,certificateDatePayments,labPayments,portfolioPayments]){
    const row=await collection.findById(id);
    if(!row)continue;
    await reconcile(row,req.account._id);
    const current=await collection.findById(id);
    ensure(current,404,'Payment record not found');
    if(isPayuOrder(current.gatewayOrderId)&&['paid','needs_review'].includes(current.status)&&typeof current.gatewayPaymentId==='string'){
      await reconcilePayuRefund(current,current.gatewayOrderId,current.gatewayPaymentId,req.account._id);
    }
    await audit(req.account._id,'payment.manual_reconcile',row._id);
    return send(res,await collection.findById(id));
  }
  ensure(false,404,'Payment record not found');
}

async function findPayuOrder(transactionId:string){
  const filter={payuOrderIds:transactionId};
  return await payments.findOne(filter)??await certificateDatePayments.findOne(filter)??await examPayments.findOne(filter)??await labPayments.findOne(filter)??await portfolioPayments.findOne(filter);
}

async function reconcilePayuRefund(row:LocalPayment,transactionId:string,paymentId:string,actorId?:string){
  ensure(row.testMode===(config.PAYU_ENV==='test'),409,'This order belongs to a different PayU environment');
  const olderAmount=supersededAmount(row,transactionId);
  if(olderAmount!==undefined){
    await reconcilePayu(row,transactionId,actorId);
    const older=await supersededPayuPayments.findOne({_id:transactionId,gatewayPaymentId:paymentId});
    ensure(older,503,'Waiting for payment verification');
    const amount=await verifiedPayuRefunds(paymentId.slice('payu:'.length));
    ensure(amount<=olderAmount,409,'PayU refund amount needs review');
    await supersededPayuPayments.updateOne({_id:older._id},{$max:{refundAmount:amount}});
    return;
  }
  ensure(row.gatewayOrderId===transactionId&&row.gatewayPaymentId===paymentId,503,'Waiting for payment verification');
  const amount=await verifiedPayuRefunds(paymentId.slice('payu:'.length));
  ensure(amount<=row.amountInPaise,409,'PayU refund amount needs review');
  if(amount>0){
    const status=amount===row.amountInPaise?'refunded':'captured';
    await paymentSettlement(row)(row,{id:paymentId,order_id:transactionId,amount:row.amountInPaise,currency:row.currency,status,amount_refunded:amount},
      `payu:${transactionId}:refund:${amount}`,actorId);
  }
}

export async function payuWebhook(req:Request,res:Response){
  noStore(res);
  if(req.is('application/json')){
    requirePayu();
    const refund=payuRefundWebhook.parse(req.body);
    ensure(equal(refund.key,config.PAYU_MERCHANT_KEY),400,'Invalid PayU merchant key');
    if(refund.status.toLowerCase()!=='success')return send(res,{received:true});
    const row=await findPayuOrder(refund.merchantTxnId);
    ensure(row,404,'Payment record not found');
    await reconcilePayuRefund(row,refund.merchantTxnId,'payu:'+refund.mihpayid);
  }else{
    const transactionId=authenticatePayuCallback(req.body);
    const row=await findPayuOrder(transactionId);
    ensure(row,404,'Payment record not found');
    await reconcilePayu(row,transactionId);
  }
  return send(res,{received:true});
}

export async function payuReturn(req:Request,res:Response){
  noStore(res);
  const transactionId=authenticatePayuCallback(req.body);
  const row=await findPayuOrder(transactionId);
  ensure(row,404,'Payment record not found');
  try{
    await reconcilePayu(row,transactionId);
  }catch(error){
    // The webhook or an authenticated retry can reconcile a delayed provider response.
    if(!(error instanceof HttpError)||error.status!==502)throw error;
  }
  const target=new URL(row.portfolioId?'/student/portfolio':row.labAttemptId?'/student/virtual-labs':row.examId?'/skill-certification/attempts/'+row.attemptId:tracking(row.enrollmentId),config.FRONTEND_URL);
  target.searchParams.set('paymentReturn','payu');
  if(!row.examId){
    target.searchParams.set('paymentId',String(row._id));
    if(row.certificateRecordId)target.searchParams.set('paymentFlow','date-edit');
  }
  res.redirect(303,target.href);
}

export async function webhook(req:Request,res:Response){
  ensure(razorpayConfigured,503,'Webhook is unavailable');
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
    const row=correction??await payments.findOne({gatewayOrderId:payment.order_id})??await examPayments.findOne({gatewayOrderId:payment.order_id})??await labPayments.findOne({gatewayOrderId:payment.order_id});
    ensure(row,503,'Waiting for order registration');
    await paymentSettlement(row)(row,payment,'gateway:'+payment.id+':'+payment.status+':'+(payment.amount_refunded??0));
  }
  send(res,{received:true});
}
