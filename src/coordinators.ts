import {randomBytes} from 'node:crypto';
import QRCode from 'qrcode';
import {Router} from 'express';
import {z} from 'zod';
import {config,payuConfigured} from './config.js';
import {coordinatorApplications,coordinatorPayouts,portfolios,referralRewards,referrals,transaction,users,notifications} from './models.js';
import {freeDeadline,portfolioState,portfolioViolations,type PortfolioContent,type PortfolioTerm} from './portfolio-policy.js';
import {audit,duplicate,ensure,escaped,key,notify,send,string} from './http.js';
import {commissionAmounts,readCommissionSettings,type CommissionProduct} from './coordinator-commission.js';

export const inviteCode=z.string().regex(/^[a-f\d]{32}$/,'This coordinator invitation link is invalid');
export const rewardPaise=z.number().int().min(0).max(100_000_000);
const upiId=z.string().trim().max(100).toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{1,79}@[a-z][a-z0-9]{1,39}$/,'Enter a valid UPI ID, such as name@bank');
const coordinatorTelegramUrl='https://t.me/+CmOpl9E6wpFmYmI1';
const telegramRequired='The coordinator must open their Telegram channel link to unlock payouts';
const testMode=()=>payuConfigured ? config.PAYU_ENV==='test' : !config.RAZORPAY_KEY_ID.startsWith('rzp_live_');
export const paymentTestMode=testMode;
const indiaOffset=330*60_000;
const indianMonth=(date=new Date())=>new Date(date.getTime()+indiaOffset).toISOString().slice(0,7);
const monthSchema=z.string().regex(/^20\d\d-(?:0[1-9]|1[0-2])$/,'Choose a valid month');
const nextMonth=(month:string)=>{
  const [year,index]=month.split('-').map(Number);
  return new Date(Date.UTC(year,index,1)-indiaOffset);
};
export async function attributeReferral(code:string|undefined,userId:unknown){
  if(!code)return;
  const coordinator=await coordinatorApplications.findOne({inviteCode:code,status:'approved'}).select('userId');
  ensure(coordinator&&await users.exists({_id:coordinator.userId,role:'coordinator',accountStatus:'active'}),400,'This coordinator invitation is unavailable. Open the sign-up page directly to continue without it.');
  await referrals.create({userId,coordinatorId:coordinator.userId,revision:0});
}
export async function creditReferral(payment:Record<string,any>,product:CommissionProduct){
  if(!(payment.amountInPaise>0)||await referralRewards.exists({paymentId:payment._id}))return;
  const referral=await referrals.findOneAndUpdate({userId:payment.userId},{$inc:{revision:1}});
  if(!referral)return;
  const {rows}=await readCommissionSettings();
  const rule=rows.find(row=>row.product===product);
  if(!rule)return;
  const {commissionPaise,receivingPaise}=commissionAmounts(rule,payment.amountInPaise-(payment.refundAmount??0));
  if(commissionPaise<=0)return;
  const coordinator=await coordinatorApplications.updateOne({userId:referral.coordinatorId,status:'approved'},{$inc:{revision:1}},{timestamps:false});
  if(!coordinator.matchedCount)return;
  await referralRewards.create({coordinatorId:referral.coordinatorId,userId:payment.userId,paymentId:payment._id,product,
    amountPaise:commissionPaise,earnedAt:new Date(),testMode:payment.testMode??testMode(),active:true,
    commissionTerms:{...rule,paidPaise:payment.amountInPaise,receivingPaise,commissionPaise}});
}
export async function reverseReferral(payment:Record<string,any>){
  const reward=await referralRewards.findOne({paymentId:payment._id,active:true});
  if(!reward)return;
  await referrals.updateOne({userId:reward.userId},{$inc:{revision:1}});
  await coordinatorApplications.updateOne({userId:reward.coordinatorId},{$inc:{revision:1}},{timestamps:false});
  await referralRewards.updateOne({_id:reward._id,active:true},{$set:{active:false,reversedAt:new Date()}});
}
const application=z.object({
  college:string(3,150),city:string(2,100),branch:string(2,100),year:string(1,40),motivation:string(0,1000).default(''),
  policyAccepted:z.literal(true,{error:'Accept the College Coordinator Policy to submit your application'}),
}).strict();
export const coordinatorApply=Router();
coordinatorApply.get('/',async(req,res)=>send(res,await coordinatorApplications.findOne({userId:req.account._id})
  .select('college city branch year motivation status feedback reviewedAt policyAcceptedAt').lean()));
coordinatorApply.post('/',async(req,res)=>{
  ensure(req.account.role==='student',403,'A student account is required to apply');
  const {college,city,branch,year,motivation}=application.parse(req.body);
  const collegeKey=college.normalize('NFKC').toLowerCase().replace(/\s+/g,' ');
  const applicant=req.account;
  try{
    await transaction(async()=>{
      const row=await coordinatorApplications.findOneAndUpdate({userId:applicant._id,status:{$ne:'approved'}},{$set:{
        college,city,branch,year,motivation,collegeKey,policyAcceptedAt:new Date(),
        fullName:applicant.fullName,email:applicant.email,mobileNumber:applicant.mobileNumber,status:'pending',
      },$unset:{feedback:1,reviewedAt:1,reviewedBy:1},$setOnInsert:{revision:0}},{upsert:true,new:true});
      ensure(row,409,'Coordinator approval has already been granted');
    });
  }catch(error){if(duplicate(error,'userId'))ensure(false,409,'Coordinator approval has already been granted');throw error;}
  send(res,{status:'pending'},201);
});
type FinancialRow={month:string;earnedPaise:number;reversedPaise:number;paidPaise:number;payablePaise:number;qualified:number};
async function summary(id:any,month:string,isTest:boolean):Promise<FinancialRow>{
  const start=new Date(Date.parse(month+'-01T00:00:00Z')-indiaOffset);
  const end=nextMonth(month);
  const rewards=await referralRewards.aggregate([
      {$match:{coordinatorId:id,testMode:isTest,earnedAt:{$lt:end}}},
      {$group:{_id:null,earned:{$sum:{$cond:[{$gte:['$earnedAt',start]},'$amountPaise',0]}},
        reversed:{$sum:{$cond:[{$and:[{$gte:['$reversedAt',start]},{$lt:['$reversedAt',end]}]},'$amountPaise',0]}},
        net:{$sum:{$cond:[{$and:[{$ne:[{$ifNull:['$reversedAt',null]},null]},{$lt:['$reversedAt',end]}]},0,'$amountPaise']}},
        qualified:{$sum:{$cond:['$active',1,0]}}}},
  ]);
  const transfers=await coordinatorPayouts.aggregate([
      {$match:{coordinatorId:id,testMode:isTest}},
      {$group:{_id:null,total:{$sum:'$amountPaise'},selected:{$sum:{$cond:[{$eq:['$month',month]},'$amountPaise',0]}}}},
  ]);
  const reward=rewards[0],paid=transfers[0];
  return {month,earnedPaise:reward?.earned??0,reversedPaise:reward?.reversed??0,paidPaise:paid?.selected??0,
    payablePaise:Math.max(0,(reward?.net??0)-(paid?.total??0)),qualified:reward?.qualified??0};
}
export const coordinatorDashboard=Router();
coordinatorDashboard.post('/telegram-click',async(req,res)=>{
  z.object({}).strict().parse(req.body??{});
  const result=await coordinatorApplications.updateOne({userId:req.account._id,status:'approved'},
    [{$set:{telegramClickedAt:{$ifNull:['$telegramClickedAt',new Date()]}}}],{timestamps:false});
  ensure(result.matchedCount,404,'Coordinator profile is unavailable');
  send(res,{recorded:true});
});
coordinatorDashboard.patch('/upi',async(req,res)=>{
  const input=z.object({upiId}).strict().parse(req.body);
  const profile=await coordinatorApplications.findOneAndUpdate({
    userId:req.account._id,status:'approved',telegramClickedAt:{$type:'date'},
  },{$set:input});
  ensure(profile,409,'Click Join Coordinator Telegram to unlock UPI setup');
  send(res,input);
});
coordinatorDashboard.get('/',async(req,res)=>{
  const month=monthSchema.parse(req.query.month??indianMonth());
  ensure(month<=indianMonth(),400,'Choose the current month or an earlier month');
  const profile=await coordinatorApplications.findOne({userId:req.account._id,status:'approved'}).lean();
  ensure(profile,404,'Coordinator profile is unavailable');
  const isTest=testMode(),coordinatorId=profile.userId;
  const [financials,signups,rewards,history,commission]=await Promise.all([
    summary(coordinatorId,month,isTest),referrals.countDocuments({coordinatorId}),
    referralRewards.countDocuments({coordinatorId,testMode:isTest,active:true}),
    coordinatorPayouts.find({coordinatorId,testMode:isTest}).select('month reference amountPaise createdAt upiId emailStatus').sort({createdAt:-1}).limit(24).lean(),
    readCommissionSettings(),
  ]);
  const currentMonth=indianMonth();
  const balance=month===currentMonth?financials.payablePaise:(await summary(coordinatorId,currentMonth,isTest)).payablePaise;
  send(res,{college:profile.college,inviteCode:profile.inviteCode,upiId:profile.upiId,signups,rewards,financials,balancePaise:balance,history,commission,testMode:isTest,currentMonth,
    telegramUrl:coordinatorTelegramUrl,payoutUnlocked:Boolean(profile.telegramClickedAt)});
});
export const adminCoordinators=Router();
adminCoordinators.get('/',async(req,res)=>{
  const input=z.object({page:z.coerce.number().int().min(1).max(10000).default(1),q:string(0,100).default(''),
    status:z.enum(['pending','approved','rejected','removed']).optional(),month:monthSchema.default(indianMonth())}).parse(req.query);
  ensure(input.month<=indianMonth(),400,'Choose the current month or an earlier month');
  const filter={...(input.status?{status:input.status}:{}),...(input.q?{$or:['fullName','college','email'].map(field=>({[field]:new RegExp(escaped(input.q),'i')}))}:{})};
  const limit=15,isTest=testMode();
  const [rows,total]=await Promise.all([
    coordinatorApplications.find(filter).sort({createdAt:-1,_id:-1}).skip((input.page-1)*limit).limit(limit).lean(),
    coordinatorApplications.countDocuments(filter),
  ]);
  const items=await Promise.all(rows.map(async row=>['approved','removed'].includes(row.status)?{
    ...row,signups:await referrals.countDocuments({coordinatorId:row.userId}),
    financials:await summary(row.userId,indianMonth(),isTest),
  }:row));
  send(res,{items,total,page:input.page,limit,month:input.month,currentMonth:indianMonth(),testMode:isTest});
});
adminCoordinators.get('/:id/referrals',async(req,res)=>{
  const page=z.coerce.number().int().min(1).max(10000).default(1).parse(req.query.page);
  const row=await coordinatorApplications.findById(key(req)).select('userId').lean();
  ensure(row,404,'Coordinator application not found');
  const filter={coordinatorId:row.userId},limit=15;
  const [items,total]=await Promise.all([
    referrals.aggregate([
      {$match:filter},{$sort:{createdAt:-1,_id:-1}},{$skip:(page-1)*limit},{$limit:limit},
      {$lookup:{from:users.collection.name,localField:'userId',foreignField:'_id',pipeline:[{$project:{fullName:1,email:1}}],as:'student'}},
      {$set:{student:{$first:'$student'}}},{$project:{'student.fullName':1,'student.email':1,createdAt:1}},
    ]),referrals.countDocuments(filter),
  ]);
  send(res,{items,total,page,limit});
});
adminCoordinators.post('/:id/remove',async(req,res)=>{
  const {reason}=z.object({reason:string(3,1000)}).strict().parse(req.body);
  await transaction(async()=>{
    const row=await coordinatorApplications.findOneAndUpdate({_id:key(req),status:'approved'},
      {$set:{status:'removed',feedback:reason,reviewedBy:req.account._id,reviewedAt:new Date()},$unset:{inviteCode:1},$inc:{revision:1}});
    ensure(row,409,'This coordinator is no longer active');
    await users.updateOne({_id:row.userId,role:'coordinator'},{$set:{role:'student'}});
    const portfolio=await portfolios.findOne({userId:row.userId}).lean<PortfolioTerm&{content:PortfolioContent}>();
    if(portfolio){
      const now=new Date();
      const {tier}=portfolioState(portfolio,now);
      const exceedsLimits=portfolioViolations(portfolio.content,tier).length>0;
      await portfolios.updateOne({userId:row.userId},{$inc:{revision:1},$set:{
        ...(tier==='free'?{lastOwnerAt:now,freeDeadline:freeDeadline(now)}:{}),
        ...(exceedsLimits?{published:false}:{}),
      },$unset:{freeNotifiedFor:1}});
    }
    await notify(row.userId,'Coordinator role removed',reason,'/college-coordinator');
    await audit(req.account._id,'coordinator.remove',row._id,{reason});
  });
  send(res,{removed:true});
});
adminCoordinators.post('/:id/review',async(req,res)=>{
  const input=z.object({decision:z.enum(['approved','rejected']),feedback:string(0,1000).default('')}).strict().parse(req.body);
  if(input.decision==='rejected')ensure(input.feedback.length>=3,400,'Enter a reason for rejecting this application');
  try{
    await transaction(async()=>{
      const row=await coordinatorApplications.findOne({_id:key(req),status:'pending'});
      ensure(row,409,'This coordinator application is no longer pending');
      if(input.decision==='approved'){
        const changed=await users.updateOne({_id:row.userId,role:'student',accountStatus:'active'},{$set:{role:'coordinator'}});
        ensure(changed.modifiedCount,409,'Only an active student can be approved');
        await portfolios.updateOne({userId:row.userId},{$inc:{revision:1}});
        row.inviteCode=randomBytes(16).toString('hex');
      }
      row.status=input.decision;
      row.feedback=input.feedback;
      row.reviewedBy=req.account._id;
      row.reviewedAt=new Date();
      await row.save();
      await notify(row.userId,'Coordinator application '+input.decision,input.feedback||'Open your coordinator dashboard to get your invitation link.',
        input.decision==='approved'?'/coordinator':'/college-coordinator');
      await audit(req.account._id,'coordinator.'+input.decision,row._id,{feedback:input.feedback});
    });
  }catch(error){
    if(duplicate(error,'collegeKey'))ensure(false,409,'This college already has an approved coordinator');
    throw error;
  }
  send(res,{status:input.decision});
});
adminCoordinators.get('/:id/payout-qr',async(req,res)=>{
  const row=await coordinatorApplications.findOne({_id:key(req),status:{$in:['approved','removed']}}).select('userId fullName upiId status telegramClickedAt').lean();
  ensure(row?.upiId,409,'The approved coordinator must save a UPI ID first');
  ensure(row.status==='removed'||row.telegramClickedAt,409,telegramRequired);
  const isTest=testMode();
  const {payablePaise:amountPaise}=await summary(row.userId,indianMonth(),isTest);
  ensure(amountPaise>0,409,'The coordinator has no balance to pay');
  const params=new URLSearchParams({
    pa:row.upiId,pn:row.fullName,am:(amountPaise/100).toFixed(2),cu:'INR',tn:'DInterns coordinator payout',
  });
  const payload=isTest?row.upiId:'upi://pay?'+params.toString().replaceAll('+','%20');
  const qr=await QRCode.toDataURL(payload,{width:256,margin:4,errorCorrectionLevel:'M'});
  send(res,{qr,upiId:row.upiId,amountPaise,testMode:isTest});
});
adminCoordinators.get('/:id/payouts',async(req,res)=>{
  const row=await coordinatorApplications.findOne({_id:key(req),status:{$in:['approved','removed']}}).select('userId');
  ensure(row,404,'Approved coordinator not found');
  const reports=await coordinatorPayouts.find({coordinatorId:row.userId,testMode:testMode()})
    .select('month reference amountPaise createdAt upiId recipientName college emailStatus').sort({createdAt:-1}).limit(100).lean();
  send(res,reports);
});
adminCoordinators.post('/:id/payout',async(req,res)=>{
  const input=z.object({reference:string(3,100),amountPaise:rewardPaise.positive(),upiId}).strict().parse(req.body);
  const month=indianMonth();
  const isTest=testMode();
  try{
    await transaction(async()=>{
      const row=await coordinatorApplications.findOneAndUpdate({_id:key(req),status:{$in:['approved','removed']}},{$inc:{revision:1}},{timestamps:false});
      ensure(row,404,'Approved coordinator not found');
      ensure(row.status==='removed'||row.telegramClickedAt,409,telegramRequired);
      ensure(row.upiId&&row.upiId===input.upiId,409,'The coordinator must save a UPI ID. Refresh to confirm the current UPI ID.');
      const financials=await summary(row.userId,month,isTest);
      ensure(input.amountPaise<=financials.payablePaise,409,'The balance is below this transfer amount. Refresh the payout report.');
      const recipient=await users.findById(row.userId).select('email').lean();
      const payout=await coordinatorPayouts.create({coordinatorId:row.userId,testMode:isTest,month,...input,
        recipientName:row.fullName,college:row.college,recordedBy:req.account._id,
        ...(!isTest&&recipient?.email?{emailTo:recipient.email,emailStatus:'pending',emailNextAt:new Date(),emailAttempts:0}:{}),
      });
      const amount=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(input.amountPaise/100);
      await notifications.create({userId:row.userId,popup:true,href:row.status==='removed'?'/college-coordinator':'/coordinator',
        title:isTest?'Test payout recorded':'Coordinator payout received',
        body:amount+' payout recorded. Transfer reference: '+input.reference,
      });
      await audit(req.account._id,'coordinator.payout',payout._id,{month,amountPaise:input.amountPaise,reference:input.reference,testMode:isTest});
    });
  }catch(error){if(duplicate(error))ensure(false,409,'This payout or transfer reference is already recorded');throw error;}
  send(res,{recorded:true},201);
});
