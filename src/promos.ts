import {randomInt} from 'node:crypto';
import {Router} from 'express';
import type {Model} from 'mongoose';
import {z} from 'zod';
import {config,paymentsConfigured} from './config.js';
import {examCertificateFee} from './exams.js';
import {duplicate,email,ensure,send} from './http.js';
import {labCertificates,labPayments,payments,promoRedemptions,promos,transaction,users} from './models.js';
import {labFee} from './lab-curriculum.js';
import {paymentTestMode} from './coordinators.js';

export const internshipBundleFee=12900;
export const internshipPlan=z.enum(['certificate','certificate-lab']);
const promoAlphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export async function issueInternshipLabPromo(payment:Record<string,any>){
  if(payment.plan!=='certificate-lab')return;
  const code=Array.from({length:7},()=>promoAlphabet[randomInt(promoAlphabet.length)]).join('');
  const expiresAt=new Date(Date.now()+365*86_400_000);
  const promo=await promos.findOneAndUpdate({bundlePaymentId:payment._id},{$setOnInsert:{
    code,product:'virtual-lab',percent:100,audience:'selected',userIds:[payment.userId],maxUsers:1,used:0,
    expiresAt,testMode:payment.testMode===true,
  }},{upsert:true,new:true});
  await payments.updateOne({_id:payment._id},{$set:{labPromoCode:promo.code}});
  return promo.code;
}

export async function revokeInternshipLabPromo(paymentId:unknown){
  await promos.updateOne({bundlePaymentId:paymentId},{$set:{revokedAt:new Date()}});
  const related={bundlePaymentId:paymentId,amountInPaise:0};
  const paymentIds=await labPayments.distinct('_id',related);
  await labPayments.updateMany(related,{$set:{status:'refunded',refundedAt:new Date(),refundAmount:0}});
  await labCertificates.updateMany({paymentId:{$in:paymentIds}},{$set:{status:'revoked'}});
}

export const promoCodeInput=z.string().trim().toUpperCase().regex(/^[A-Z0-9]{7}$/,'Enter a 7-character promo code using letters and numbers');
export const certificateProduct=z.enum(['internship','skill','virtual-lab']);
type Product=z.infer<typeof certificateProduct>;
type PaymentModel=Model<Record<string,any>>;
const baseAmount=(product:Product)=>({internship:config.CERTIFICATE_FEE_PAISE,skill:examCertificateFee,'virtual-lab':labFee})[product];
const price=(original:number,percent:number)=>Math.round(original*(100-percent)/100);
const endOfDayIndia=(day:string)=>new Date(Date.parse(day+'T00:00:00+05:30')+86_400_000);
const canAddPromo=(row:Record<string,any>)=>row.status==='created'&&!row.promoId&&!row.gatewayOrderId&&!row.lease&&!row.orderAttemptAt;
export type PromoReplacement={orderId:string;orderIds:string[];amountInPaise:number;paymentId:string};

function canReplaceOrder(row:Record<string,any>,replacement?:PromoReplacement){
  return replacement&&String(row._id)===replacement.paymentId&&row.gatewayOrderId===replacement.orderId&&
    row.amountInPaise===replacement.amountInPaise&&!row.gatewayPaymentId&&!row.promoId&&!row.lease&&
    ['created','failed'].includes(row.status);
}

async function eligiblePromo(code:string,product:Product,userId:string){
  const promo=await promos.findOne({
    code,product,expiresAt:{$gt:new Date()},revokedAt:{$exists:false},testMode:{$in:[null,paymentTestMode()]},
    $or:[{audience:'everyone'},{audience:'selected',userIds:userId}],
  });
  ensure(promo,400,'This promo code is invalid, expired or unavailable for your account or certificate');
  return promo;
}

export const adminPromos=Router();
adminPromos.get('/',async(_req,res)=>{
  const items=await promos.find({expiresAt:{$gt:new Date()}}).sort({createdAt:-1}).limit(100).select('-userIds').lean();
  send(res,items);
});
const promoForm=z.object({
  code:promoCodeInput,product:certificateProduct,percent:z.number().int().min(1).max(100),
  audience:z.enum(['everyone','selected']),selectedEmails:z.array(email).max(200).default([]),
  maxUsers:z.number().int().min(1).max(1_000_000),expiryDate:z.iso.date(),
}).strict();
adminPromos.post('/',async(req,res)=>{
  const {code,product,percent,audience,selectedEmails,maxUsers,expiryDate}=promoForm.parse(req.body);
  const expiresAt=endOfDayIndia(expiryDate);
  ensure(expiresAt>new Date(),400,'Choose an expiry date that has not passed');
  const amount=price(baseAmount(product),percent);
  ensure(amount===0||amount>=100,400,'Choose a discount that leaves at least ₹1 payable, or use 100%');
  const addresses=[...new Set(selectedEmails)];
  ensure(audience==='everyone'||addresses.length>0,400,'Enter at least one selected account email');
  const selected=audience==='selected'?await users.find({email:{$in:addresses},role:{$in:['student','coordinator']}}).select('_id').lean():[];
  ensure(audience==='everyone'||selected.length===addresses.length,400,'One or more selected emails do not match a student or coordinator account');
  try{
    const row=await transaction(async()=>{
      await promos.deleteOne({code,expiresAt:{$lte:new Date()}});
      return promos.create({code,product,percent,audience,userIds:selected.map(user=>user._id),maxUsers,used:0,expiresAt});
    });
    send(res,{code:row.code},201);
  }catch(error){if(duplicate(error,'code'))ensure(false,409,'This promo code already exists');throw error;}
});

export async function promoQuote(code:string,product:Product,userId:string,order:Record<string,any>|null,replacement?:PromoReplacement){
  ensure(product!=='internship'||order?.plan!=='certificate-lab',409,'Promo codes apply to the ₹99 internship plan');
  const promo=await eligiblePromo(code,product,userId);
  const existing=await promoRedemptions.findOne({promoId:promo._id,userId}).select('paymentId').lean();
  if(order&&!canAddPromo(order)&&!canReplaceOrder(order,replacement)){
    ensure(order.promoCode===promo.code&&String(order.promoId)===String(promo._id),409,'A checkout with a fixed price already exists for this certificate');
  }
  ensure(!existing||String(existing.paymentId)===String(order?._id),409,'You already used this promo code');
  ensure(existing||promo.used<promo.maxUsers,409,'This promo code has reached its user limit');
  const originalAmountInPaise=baseAmount(product);
  return {code:promo.code,percent:promo.percent,originalAmountInPaise,amountInPaise:price(originalAmountInPaise,promo.percent)};
}

export async function certificateOrder(collection:PaymentModel,filter:Record<string,any>,fields:Record<string,any>,product:Product,code?:string,replacement?:PromoReplacement){
  const bundle=product==='internship'&&fields.plan==='certificate-lab';
  const originalAmountInPaise=bundle?internshipBundleFee:baseAmount(product);
  ensure(!bundle||!code,400,'Promo codes apply to the ₹99 internship plan');
  const checkPlan=(row:Record<string,any>)=>ensure(product!=='internship'||!fields.plan||(row.plan??'certificate')===fields.plan,409,
    'This enrollment already has a checkout for a different plan. Continue with that plan.');
  try{
    return await transaction(async()=>{
      const current=await collection.findOne(filter);
      if(current)checkPlan(current);
      if(current&&(!code||current.promoCode===code))return current;
      if(!code){
        ensure(paymentsConfigured,503,'Certificate payments are currently unavailable');
        return collection.create({...filter,...fields,amountInPaise:originalAmountInPaise});
      }
      const replace=current&&canReplaceOrder(current,replacement)?replacement:undefined;
      ensure(!current||canAddPromo(current)||replace,409,'This checkout cannot be repriced while payment is pending or already processed');
      const promo=await eligiblePromo(code,product,fields.userId??filter.userId);
      const amountInPaise=price(originalAmountInPaise,promo.percent);
      ensure(amountInPaise===0||paymentsConfigured,503,'Certificate payments are currently unavailable');
      const updated=await promos.updateOne({_id:promo._id,expiresAt:{$gt:new Date()},revokedAt:{$exists:false},used:{$lt:promo.maxUsers}},{$inc:{used:1}});
      ensure(updated.modifiedCount,409,'This promo code has expired or reached its user limit');
      const pricing={amountInPaise,originalAmountInPaise,promoId:promo._id,promoCode:promo.code,
        ...(product==='virtual-lab'&&promo.bundlePaymentId?{bundlePaymentId:promo.bundlePaymentId}:{})};
      const order=replace&&current
        ?await collection.findOneAndUpdate({_id:current._id,status:current.status,gatewayOrderId:replace.orderId,
          amountInPaise:replace.amountInPaise,promoId:{$exists:false}},{
          $set:{...pricing,status:'created',supersededPayuOrders:{ids:replace.orderIds,amountInPaise:replace.amountInPaise}},
          $unset:{gatewayOrderId:1,orderAttemptAt:1},
          $addToSet:{payuOrderIds:{$each:replace.orderIds}},
        },{new:true})
        :current
        ?await collection.findOneAndUpdate({_id:current._id,status:'created',gatewayOrderId:{$exists:false},
          lease:{$exists:false},orderAttemptAt:{$exists:false},promoId:{$exists:false}},{$set:pricing},{new:true})
        :await collection.create({...filter,...fields,...pricing});
      ensure(order,409,'The checkout changed. Refresh and try again');
      await promoRedemptions.create({promoId:promo._id,userId:order.userId,paymentId:order._id,expiresAt:promo.expiresAt});
      return order;
    });
  }catch(error){
    if(!duplicate(error))throw error;
    const existing=await collection.findOne(filter);
    if(existing)checkPlan(existing);
    if(existing&&(!code||existing.promoCode===code))return existing;
    ensure(false,409,'This promo code was already used or the checkout changed');
  }
}
