import {indiaDate,nextPayDate} from './company-payout-report.js';
import {randomBytes} from 'node:crypto';
import QRCode from 'qrcode';
import {Router} from 'express';
import {z} from 'zod';
import {config,payuConfigured} from './config.js';
import {coordinatorApplications,coordinatorPayouts,portfolios,referralRewards,referrals,transaction,users,notifications,enrollments,examAttempts,labCertificates} from './models.js';
import {internshipProgress,progressStages,type ProgressStage} from './admin-internship-progress.js';
import {queueMail} from './email.js';
import {qualifyingInternship} from './portfolio-credentials.js';
import {trimPortfolio,yearsAfter,freeDeadline,portfolioState,portfolioViolations,type PortfolioContent,type PortfolioTerm} from './portfolio-policy.js';
import {audit,duplicate,ensure,escaped,key,noStore,notify,send,string} from './http.js';
import {commissionAmounts,readCommissionSettings,type CommissionProduct} from './coordinator-commission.js';

async function coordinatorPaySchedule(){
  const {payoutDay}=await readCommissionSettings();
  const today=indiaDate(),payOn=nextPayDate(payoutDay,today);
  return {payOn,canPay:payOn===today};
}
async function requireCoordinatorPayDay(){
  const {payOn,canPay}=await coordinatorPaySchedule();
  ensure(canPay,409,'Coordinator payouts open only on '+payOn+' (IST)');
}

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
const graceMs=72*3600_000;
const activeTerm=(now=new Date())=>({status:'approved',$and:[
  {$or:[{termEndsAt:{$gt:now}},{termEndsAt:null}]},
  {$or:[{inactivityEndsAt:{$gt:now}},{inactivityEndsAt:null}]},
]});
export function referralDeadline(start:Date){
  const local=new Date(start.getTime()+indiaOffset);
  const day=local.getUTCDate();
  local.setUTCMonth(local.getUTCMonth()+6,1);
  const last=new Date(Date.UTC(local.getUTCFullYear(),local.getUTCMonth()+1,0)).getUTCDate();
  local.setUTCDate(Math.min(day,last));
  return new Date(local.getTime()-indiaOffset);
}
function termEnd(start:Date){
  return new Date(yearsAfter(new Date(start.getTime()+indiaOffset),1).getTime()-indiaOffset);
}
async function releaseRole(row:Record<string,any>,now:Date){
    await users.updateOne({_id:row.userId,role:'coordinator'},{$set:{role:'student'}});
    const portfolio=await portfolios.findOne({userId:row.userId}).lean<PortfolioTerm&{content:PortfolioContent}>();
    if(portfolio){
      const state=portfolioState(portfolio,now);
      const tier=state.status!=='active'||(state.tier==='internship'&&
        !await qualifyingInternship(row.userId,{required:portfolio.internshipClaim?.certificateId}))?'free':state.tier;
      const exceedsLimits=portfolioViolations(portfolio.content,tier).length>0;
      await portfolios.updateOne({userId:row.userId},{$inc:{revision:1},$set:{
        tier,...(tier==='free'?{lastOwnerAt:now,freeDeadline:freeDeadline(now)}:{}),
        ...(exceedsLimits?{published:false,content:trimPortfolio(portfolio.content,tier)}:{}),
      },$unset:{freeNotifiedFor:1}});
    }
}
export async function sweepCoordinators(now=new Date()){
  // Older approvals predate explicit deadlines. Anchor them to their original decision.
  const legacy=await coordinatorApplications.find({$or:[
    {status:'approved',termEndsAt:null},{status:'approved',inactivityEndsAt:null},{status:'removed',reapplyUntil:null}
  ]}).limit(250).lean();
  for(const row of legacy){
    const start=row.reviewedAt??row.createdAt;
    if(!start)continue;
    const latest=row.status==='approved'?await referrals.findOne({coordinatorId:row.userId,createdAt:{$gte:start}})
      .sort({createdAt:-1}).select('createdAt').lean():null;
    const deadlines=row.status==='approved'?{
      termEndsAt:row.termEndsAt??termEnd(start),
      inactivityEndsAt:row.inactivityEndsAt??referralDeadline(latest?.createdAt??start),
    }:{reapplyUntil:new Date(start.getTime()+graceMs)};
    await coordinatorApplications.updateOne({_id:row._id,status:row.status,revision:row.revision??null},
      {$set:deadlines},{timestamps:false});
  }
  const due={$or:[{status:'approved',termEndsAt:{$lte:now}},{status:'approved',inactivityEndsAt:{$lte:now}},
    {status:'removed',reapplyUntil:{$lte:now}}]};
  const rows=await coordinatorApplications.find(due).select('_id').limit(100).lean();
  for(const item of rows)await transaction(async()=>{
    const row=await coordinatorApplications.findOneAndUpdate({_id:item._id,...due},{$inc:{revision:1}},{timestamps:false});
    if(!row)return;
    await releaseRole(row,now);
    await referrals.deleteMany({coordinatorId:row.userId});
    const balance=await summary(row.userId,indianMonth(now),false);
    if(balance.payablePaise>0){
      // Keep only the fields needed to settle unpaid live commissions.
      await coordinatorApplications.replaceOne({_id:row._id},{userId:row.userId,fullName:row.fullName,upiId:row.upiId,status:'settlement',revision:0});
    }else await coordinatorApplications.deleteOne({_id:row._id});
    if(row.status==='approved'){
      const inactive=row.inactivityEndsAt&&row.inactivityEndsAt<=now&&(!row.termEndsAt||row.inactivityEndsAt<row.termEndsAt);
      await queueMail(row.userId,'info','Your DInterns College Coordinator term has ended',{
        lines:[inactive?'Your coordinator role ended because no student signed up through your link for six months.':'Your one-year coordinator term has ended.',
          'Your student account remains active. Your invitation link and coordinator benefits have ended. Portfolio entries beyond your remaining plan limits have been removed. Any unpaid eligible commission remains payable.'],
        href:'/college-coordinator',action:'View coordinator programme',
      });
    }else await notify(row.userId,'Coordinator term ended','Your coordinator profile has expired. Your student account remains active.','/college-coordinator');
  });
}
export async function attributeReferral(code:string|undefined,userId:unknown){
  if(!code)return;
  const now=new Date();
  const coordinator=await coordinatorApplications.findOneAndUpdate({inviteCode:code,...activeTerm(now)},{$inc:{revision:1},$max:{inactivityEndsAt:referralDeadline(now)}},{timestamps:false}).select('userId');
  ensure(coordinator&&await users.exists({_id:coordinator.userId,role:'coordinator',accountStatus:'active'}),400,'This coordinator invitation is unavailable. Open the sign-up page directly to continue without it.');
  await referrals.create({userId,createdAt:now,coordinatorId:coordinator.userId,revision:0});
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
  const coordinator=await coordinatorApplications.updateOne({userId:referral.coordinatorId,...activeTerm()},{$inc:{revision:1}},{timestamps:false});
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
const coordinatorAssessment=application.extend({
  motivation:string(20,1000),
  linkedinProfile:string(1,300).refine(value=>{
    try{
      const url=new URL(value);
      return url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&
        /^(?:www\.|[a-z]{2}\.)?linkedin\.com$/.test(url.hostname)&&/^\/in\/[a-z0-9_%-]+\/?$/i.test(url.pathname);
    }catch{return false;}
  },'Enter an HTTPS LinkedIn profile URL such as https://www.linkedin.com/in/your-name'),
  promotionPlan:string(30,1200),
  monthlySignups:z.number().int().nonnegative().safe(),
  weeklyHours:z.number().int().min(1).max(168),
  outreachSample:string(20,600),
  leadershipExperience:string(0,800).default(''),
});
export const coordinatorApply=Router();
coordinatorApply.get('/',async(req,res)=>send(res,await coordinatorApplications.findOne({userId:req.account._id,status:{$ne:'settlement'}})
  .select('college city branch year motivation linkedinProfile promotionPlan monthlySignups weeklyHours outreachSample leadershipExperience status feedback reviewedAt policyAcceptedAt termEndsAt reapplyUntil').lean()));
coordinatorApply.post('/',async(req,res)=>{


  const applicant=req.account;
  try{
    await transaction(async()=>{
      const existing=await coordinatorApplications.findOne({userId:applicant._id}).select('status userId reapplyUntil monthlySignups').lean();
      // An existing pending application may still use the previous form.
      const legacy=existing?.status==='pending'&&existing.monthlySignups==null&&req.body?.monthlySignups===undefined;
      const {policyAccepted,...answers}=(legacy?application:coordinatorAssessment).parse(req.body);
      const collegeKey=answers.college.normalize('NFKC').toLowerCase().replace(/\s+/g,' ');
      const now=new Date();
      if(existing?.status==='removed'){
        ensure(existing.reapplyUntil>now,409,'The reapply window has ended. Refresh after the expired profile is cleared.');
        await releaseRole(existing,now);
      }else ensure(applicant.role==='student'&&existing?.status!=='approved',403,'A student account is required to apply');
      const row=await coordinatorApplications.findOneAndUpdate({userId:applicant._id,status:{$ne:'approved'}},{$set:{
        ...answers,collegeKey,policyAcceptedAt:now,
        fullName:applicant.fullName,email:applicant.email,mobileNumber:applicant.mobileNumber,status:'pending',
      },$unset:{termEndsAt:1,inactivityEndsAt:1,reapplyUntil:1,feedback:1,reviewedAt:1,reviewedBy:1},$setOnInsert:{revision:0}},{upsert:true,new:true});
      ensure(row,409,'Coordinator approval has already been granted');
    });
  }catch(error){if(duplicate(error,'userId'))ensure(false,409,'Coordinator approval has already been granted');throw error;}
  send(res,{status:'pending'},201);
});
type FinancialRow={month:string;earnedPaise:number;reversedPaise:number;paidPaise:number;payablePaise:number;qualified:number};
async function summary(id:any,month:string,isTest:boolean):Promise<FinancialRow>{
  return (await summaries([id],month,isTest))(id);
}
async function summaries(ids:any[],month:string,isTest:boolean){
  const start=new Date(Date.parse(month+'-01T00:00:00Z')-indiaOffset);
  const end=nextMonth(month);
  const rewards=await referralRewards.aggregate([
      {$match:{coordinatorId:{$in:ids},testMode:isTest,earnedAt:{$lt:end}}},
      {$group:{_id:'$coordinatorId',earned:{$sum:{$cond:[{$gte:['$earnedAt',start]},'$amountPaise',0]}},
        reversed:{$sum:{$cond:[{$and:[{$gte:['$reversedAt',start]},{$lt:['$reversedAt',end]}]},'$amountPaise',0]}},
        net:{$sum:{$cond:[{$and:[{$ne:[{$ifNull:['$reversedAt',null]},null]},{$lt:['$reversedAt',end]}]},0,'$amountPaise']}},
        qualified:{$sum:{$cond:['$active',1,0]}}}},
  ]);
  const transfers=await coordinatorPayouts.aggregate([
      {$match:{coordinatorId:{$in:ids},testMode:isTest}},
      {$group:{_id:'$coordinatorId',total:{$sum:'$amountPaise'},selected:{$sum:{$cond:[{$eq:['$month',month]},'$amountPaise',0]}}}},
  ]);
  const credits=new Map(rewards.map(row=>[String(row._id),row]));
  const debits=new Map(transfers.map(row=>[String(row._id),row]));
  return (id:unknown)=>{
  const reward=credits.get(String(id)),paid=debits.get(String(id));
  return {month,earnedPaise:reward?.earned??0,reversedPaise:reward?.reversed??0,paidPaise:paid?.selected??0,
    payablePaise:Math.max(0,(reward?.net??0)-(paid?.total??0)),qualified:reward?.qualified??0};
  };
}
export const coordinatorDashboard=Router();
coordinatorDashboard.post('/telegram-click',async(req,res)=>{
  z.object({}).strict().parse(req.body??{});
  const result=await coordinatorApplications.updateOne({userId:req.account._id,...activeTerm()},
    [{$set:{telegramClickedAt:{$ifNull:['$telegramClickedAt',new Date()]}}}],{timestamps:false});
  ensure(result.matchedCount,404,'Coordinator profile is unavailable');
  send(res,{recorded:true});
});
coordinatorDashboard.patch('/upi',async(req,res)=>{
  const input=z.object({upiId}).strict().parse(req.body);
  const profile=await coordinatorApplications.findOneAndUpdate({
    userId:req.account._id,...activeTerm(),telegramClickedAt:{$type:'date'},
  },{$set:input});
  ensure(profile,409,'Click Join Coordinator Telegram to unlock UPI setup');
  send(res,input);
});
coordinatorDashboard.get('/referrals',async(req,res)=>{
  noStore(res);
  const {page}=z.object({page:z.coerce.number().int().positive().max(10000).default(1)}).strict().parse(req.query);
  const coordinatorId=req.account._id;
  ensure(await coordinatorApplications.exists({userId:coordinatorId,...activeTerm()}),403,'Your coordinator term is not active.');
  const limit=10;
  const [items,total]=await Promise.all([
    referrals.aggregate([
      {$match:{coordinatorId}},{$sort:{createdAt:-1,_id:-1}},{$skip:(page-1)*limit},{$limit:limit},
      {$lookup:{from:users.collection.name,localField:'userId',foreignField:'_id',as:'student',
        pipeline:[{$project:{_id:0,fullName:1,email:1}}]}},
      {$lookup:{from:enrollments.collection.name,localField:'userId',foreignField:'userId',as:'internships',
        pipeline:[{$sort:{createdAt:-1}},{$project:{_id:0,domainName:1,stage:internshipProgress()}}]}},
      {$lookup:{from:examAttempts.collection.name,localField:'userId',foreignField:'userId',as:'exams',
        pipeline:[{$sort:{createdAt:-1}},{$limit:1},{$project:{_id:0,examName:1,submitted:{$ne:[{$ifNull:['$submittedAt',null]},null]}}}]}},
      {$lookup:{from:labCertificates.collection.name,localField:'userId',foreignField:'userId',as:'labs',
        pipeline:[{$match:{status:'issued',testMode:testMode()}},{$project:{_id:0,domainName:1}}]}},
      {$project:{_id:0,createdAt:1,student:{$first:'$student'},internships:1,exam:{$first:'$exams'},labs:1}},
    ]),
    referrals.countDocuments({coordinatorId}),
  ]);
  for(const item of items)for(const entry of item.internships)entry.stage=progressStages[entry.stage as ProgressStage];
  send(res,{items,total,page,limit});
});
coordinatorDashboard.get('/',async(req,res)=>{
  noStore(res);
  const month=monthSchema.parse(req.query.month??indianMonth());
  ensure(month<=indianMonth(),400,'Choose the current month or an earlier month');
  const profile=await coordinatorApplications.findOne({userId:req.account._id,...activeTerm()}).lean();
  if(!profile){
    const suspended=await coordinatorApplications.findOne({userId:req.account._id,status:'removed',reapplyUntil:{$gt:new Date()}}).select('reapplyUntil feedback').lean();
    ensure(suspended,403,'Your coordinator term has ended.');
    send(res,suspended);
    return;
  }
  const isTest=testMode(),coordinatorId=profile.userId;
  const [financials,signups,rewards,history,commission]=await Promise.all([
    summary(coordinatorId,month,isTest),referrals.countDocuments({coordinatorId}),
    referralRewards.countDocuments({coordinatorId,testMode:isTest,active:true}),
    coordinatorPayouts.find({coordinatorId,testMode:isTest}).select('month reference amountPaise createdAt upiId emailStatus').sort({createdAt:-1}).limit(24).lean(),
    readCommissionSettings(),
  ]);
  const currentMonth=indianMonth();
  const balance=month===currentMonth?financials.payablePaise:(await summary(coordinatorId,currentMonth,isTest)).payablePaise;
  const termStartsAt=profile.reviewedAt??profile.createdAt;
  send(res,{termStartsAt,inactivityEndsAt:profile.inactivityEndsAt,termEndsAt:profile.termEndsAt??termEnd(termStartsAt),college:profile.college,inviteCode:profile.inviteCode,upiId:profile.upiId,signups,rewards,financials,balancePaise:balance,history,commission,testMode:isTest,currentMonth,
    telegramUrl:coordinatorTelegramUrl,payoutUnlocked:Boolean(profile.telegramClickedAt)});
});
export const adminCoordinators=Router();
adminCoordinators.get('/',async(req,res)=>{
  const input=z.object({page:z.coerce.number().int().min(1).max(10000).default(1),q:string(0,100).default(''),
    status:z.enum(['pending','approved','rejected','removed','settlement']).optional(),month:monthSchema.default(indianMonth())}).parse(req.query);
  ensure(input.month<=indianMonth(),400,'Choose the current month or an earlier month');
  const filter={...(input.status?{status:input.status}:{status:{$ne:'settlement'}}),...(input.q?{$or:['fullName','college','email'].map(field=>({[field]:new RegExp(escaped(input.q),'i')}))}:{})};
  const limit=15,isTest=testMode();
  const [rows,total]=await Promise.all([
    coordinatorApplications.find(filter).sort({createdAt:-1,_id:-1}).skip((input.page-1)*limit).limit(limit).lean(),
    coordinatorApplications.countDocuments(filter),
  ]);
  const ids=rows.filter(row=>['approved','removed','settlement'].includes(row.status)).map(row=>row.userId);
  const items=[...rows];
  if(ids.length){
    const [counts,financials]=await Promise.all([
      referrals.aggregate([{$match:{coordinatorId:{$in:ids}}},{$group:{_id:'$coordinatorId',count:{$sum:1}}}]),
      summaries(ids,indianMonth(),isTest),
    ]);
    const signups=new Map(counts.map(row=>[String(row._id),row.count]));
    for(const row of items)if(['approved','removed','settlement'].includes(row.status))
      Object.assign(row,{signups:signups.get(String(row.userId))??0,financials:financials(row.userId)});
  }
  send(res,{items,total,page:input.page,limit,month:input.month,currentMonth:indianMonth(),testMode:isTest,...await coordinatorPaySchedule()});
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
    const row=await coordinatorApplications.findOneAndUpdate({_id:key(req),...activeTerm()},
      {$set:{status:'removed',reapplyUntil:new Date(Date.now()+graceMs),feedback:reason,reviewedBy:req.account._id,reviewedAt:new Date()},$unset:{inviteCode:1,termEndsAt:1,inactivityEndsAt:1},$inc:{revision:1}});
    ensure(row,409,'This coordinator is no longer active');
    await notify(row.userId,'Coordinator access paused',reason+' Reapply within 72 hours to request a new term.','/college-coordinator');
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
        const occupied=await coordinatorApplications.find({collegeKey:row.collegeKey,status:'approved'}).select('collegeSlot').limit(2).lean();
        ensure(occupied.length<2,409,'This college already has two approved coordinators');
        row.collegeSlot=occupied.some(item=>item.collegeSlot!==2)?2:undefined;
        const changed=await users.updateOne({_id:row.userId,role:'student',accountStatus:'active'},{$set:{role:'coordinator'}});
        ensure(changed.modifiedCount,409,'Only an active student can be approved');
        await portfolios.updateOne({userId:row.userId},{$inc:{revision:1}});
        row.inviteCode=randomBytes(16).toString('hex');
      }
      row.status=input.decision;
      row.feedback=input.feedback;
      row.reviewedBy=req.account._id;
      row.reviewedAt=new Date();
      if(input.decision==='approved'){
        row.termEndsAt=termEnd(row.reviewedAt);
        row.inactivityEndsAt=referralDeadline(row.reviewedAt);
      }
      await row.save();
      await notify(row.userId,'Coordinator application '+input.decision,input.feedback||'Open your coordinator dashboard to get your invitation link.',
        input.decision==='approved'?'/coordinator':'/college-coordinator');
      await audit(req.account._id,'coordinator.'+input.decision,row._id,{feedback:input.feedback});
    });
  }catch(error){
    if(duplicate(error,'collegeKey'))ensure(false,409,'Another application just took this college slot. Refresh and try again.');
    throw error;
  }
  send(res,{status:input.decision});
});
adminCoordinators.get('/:id/payout-qr',async(req,res)=>{
  await requireCoordinatorPayDay();
  const row=await coordinatorApplications.findOne({_id:key(req),status:{$in:['approved','removed','settlement']}}).select('userId fullName upiId status telegramClickedAt').lean();
  ensure(row?.upiId,409,'The approved coordinator must save a UPI ID first');
  ensure(row.status!=='approved'||row.telegramClickedAt,409,telegramRequired);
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
  const row=await coordinatorApplications.findOne({_id:key(req),status:{$in:['approved','removed','settlement']}}).select('userId');
  ensure(row,404,'Approved coordinator not found');
  const reports=await coordinatorPayouts.find({coordinatorId:row.userId,testMode:testMode()})
    .select('month reference amountPaise createdAt upiId recipientName college emailStatus').sort({createdAt:-1}).limit(100).lean();
  send(res,reports);
});
adminCoordinators.post('/:id/payout',async(req,res)=>{
  await requireCoordinatorPayDay();
  const input=z.object({reference:string(3,100),amountPaise:rewardPaise.positive(),upiId}).strict().parse(req.body);
  const month=indianMonth();
  const isTest=testMode();
  try{
    await transaction(async()=>{
      const row=await coordinatorApplications.findOneAndUpdate({_id:key(req),status:{$in:['approved','removed','settlement']}},{$inc:{revision:1}},{timestamps:false});
      ensure(row,404,'Approved coordinator not found');
      ensure(row.status!=='approved'||row.telegramClickedAt,409,telegramRequired);
      ensure(row.upiId&&row.upiId===input.upiId,409,'The coordinator must save a UPI ID. Refresh to confirm the current UPI ID.');
      const financials=await summary(row.userId,month,isTest);
      ensure(input.amountPaise<=financials.payablePaise,409,'The balance is below this transfer amount. Refresh the payout report.');
      const recipient=await users.findById(row.userId).select('email').lean();
      const payout=await coordinatorPayouts.create({coordinatorId:row.userId,testMode:isTest,month,...input,
        recipientName:row.fullName,college:row.college,recordedBy:req.account._id,
        ...(!isTest&&recipient?.email?{emailTo:recipient.email,emailStatus:'pending',emailNextAt:new Date(),emailAttempts:0}:{}),
      });
      if(row.status==='settlement'&&!isTest&&input.amountPaise===financials.payablePaise)
        await coordinatorApplications.deleteOne({_id:row._id,status:'settlement'});
      const amount=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(input.amountPaise/100);
      await notifications.create({userId:row.userId,popup:true,href:row.status!=='approved'?'/college-coordinator':'/coordinator',
        title:isTest?'Test payout recorded':'Coordinator payout received',
        body:amount+' payout recorded. Transfer reference: '+input.reference,
      });
      await audit(req.account._id,'coordinator.payout',payout._id,{month,amountPaise:input.amountPaise,reference:input.reference,testMode:isTest});
    });
  }catch(error){if(duplicate(error))ensure(false,409,'This payout or transfer reference is already recorded');throw error;}
  send(res,{recorded:true},201);
});
