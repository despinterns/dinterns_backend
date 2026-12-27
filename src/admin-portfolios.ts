import {publicSettings} from './public-settings.js';
import {Router} from 'express';
import type {PipelineStage} from 'mongoose';
import {z} from 'zod';
import {config} from './config.js';
import {paymentTestMode} from './coordinators.js';
import {audit,ensure,escaped,noStore,pagination,send} from './http.js';
import {role} from './auth.js';
import {stages} from './internship-lifecycle.js';
import {certificates,enrollments,payments,portfolioPayments,portfolios,settings,transaction,users} from './models.js';
import {dayMs,portfolioSiteVisible,portfolioVisibility} from './portfolio-policy.js';

const filters=pagination.pick({page:true,q:true}).extend({
  status:z.enum(['','active','inactive','expired','restricted']).default(''),
});
const limit=20;
export const adminPortfolios=Router();
adminPortfolios.use(role('admin'),(_req,res,next)=>{noStore(res);next();});
adminPortfolios.get('/visibility',async(_req,res)=>{
  send(res,{available:config.PORTFOLIO_ENABLED,visible:await portfolioSiteVisible()});
});
adminPortfolios.patch('/visibility',async(req,res)=>{
  ensure(config.PORTFOLIO_ENABLED,409,'Portfolio is disabled in this environment.');
  const {visible}=z.object({visible:z.boolean()}).strict().parse(req.body);
  await transaction(async()=>{
    await settings.updateOne({key:'main'},{$set:{showPortfolios:visible}},{upsert:true});
    await audit(req.account._id,'platform.portfolio_visibility','main',{visible});
  });
  publicSettings.clear();
  send(res,{available:config.PORTFOLIO_ENABLED,visible:portfolioVisibility(visible)});
});
adminPortfolios.get('/',async(req,res)=>{
  const input=filters.parse(req.query),now=new Date();
  const proofMode=paymentTestMode()?true:{$in:[false,null]};
  const allowTestTerms=config.PAYU_ENV==='test';
  const slug=input.q.match(/\/p\/([a-f0-9]{24})(?:[/?#]|$)/i)?.[1];
  const search=input.q?new RegExp(escaped(slug??input.q),'i'):undefined;
  const pipeline:PipelineStage[]=[
    {$lookup:{from:users.collection.name,localField:'userId',foreignField:'_id',pipeline:[
      {$project:{fullName:1,email:1,role:1,accountStatus:1}},
    ],as:'owner'}},
    {$set:{owner:{$first:'$owner'}}},
    ...(search?[{$match:{$or:[{'owner.fullName':search},{'owner.email':search},{'content.name':search},{slug:search}]}}]:[]),
    {$set:{termTier:{$cond:[{$eq:['$owner.role','coordinator']},'paid','$tier']},
      coordinator:{$eq:['$owner.role','coordinator']}}},
    {$lookup:{from:certificates.collection.name,localField:'internshipClaim.certificateId',foreignField:'certificateId',
      let:{ownerId:'$userId',verify:{$and:[{$eq:['$tier','internship']},{$ne:['$owner.role','coordinator']},{$gt:['$internshipClaim.until',now]}]}},
      pipeline:[
        {$match:{status:'issued',issueDate:{$type:'date'},$expr:{$and:['$$verify',{$eq:['$userId','$$ownerId']}]}}},
        {$lookup:{from:enrollments.collection.name,localField:'enrollmentId',foreignField:'_id',pipeline:[
          {$match:{internshipStatus:stages.complete,submissionStatus:'approved',certificateStatus:'issued',
            certificatePaymentStatus:'paid',completedAt:{$type:'date'},$expr:{$eq:['$userId','$$ownerId']}}},
        ],as:'enrollment'}},
        {$lookup:{from:payments.collection.name,localField:'paymentId',foreignField:'_id',pipeline:[
          {$match:{status:'paid',testMode:proofMode,$expr:{$eq:['$userId','$$ownerId']}}},
        ],as:'payment'}},
        {$match:{'enrollment.0':{$exists:true},'payment.0':{$exists:true}}},{$project:{_id:1}},{$limit:1},
      ],as:'internshipProof'}},
    {$set:{status:{$switch:{branches:[
      {case:{$or:[{$ne:['$owner.accountStatus','active']},{$not:[{$in:['$owner.role',['student','coordinator']]}]}]},then:'restricted'},
      {case:'$coordinator',then:'active'},
      {case:{$and:[{$eq:['$tier','free']},{$or:[{$not:[{$ifNull:['$freeDeadline',false]}]},{$gt:['$freeDeadline',now]}]}]},then:'active'},
      {case:{$and:[{$eq:['$tier','free']},{$gt:['$freeDeadline',new Date(now.getTime()-3*dayMs)]}]},then:'inactive'},
      {case:{$and:[{$eq:['$tier','paid']},{$gt:['$paidUntil',now]},...(allowTestTerms?[]:[{$ne:['$paidTestMode',true]}])]},then:'active'},
      {case:{$gt:[{$size:'$internshipProof'},0]},then:'active'},
    ],default:'expired'}}}},
    {$facet:{
      counts:[{$group:{_id:'$status',total:{$sum:1},publicCount:{$sum:{$cond:[{$and:[{$eq:['$status','active']},'$published']},1,0]}}}}],
      count:[...(input.status?[{$match:{status:input.status}}]:[]),{$count:'total'}],
      items:[
        ...(input.status?[{$match:{status:input.status}}]:[]),
        {$sort:{createdAt:-1,_id:-1}},{$skip:(input.page-1)*limit},{$limit:limit},
        {$lookup:{from:portfolioPayments.collection.name,localField:'_id',foreignField:'portfolioId',pipeline:[
          {$sort:{createdAt:-1,_id:-1}},{$limit:1},{$project:{amountInPaise:1,status:1,testMode:1,accessUntil:1}},
        ],as:'payment'}},
        {$project:{slug:1,name:'$content.name',owner:1,tier:'$termTier',status:1,published:1,coordinator:1,createdAt:1,lastOwnerAt:1,
          freeDeadline:1,paidUntil:1,internshipUntil:'$internshipClaim.until',payment:{$first:'$payment'}}},
      ],
    }},
  ];
  const [result]=await portfolios.aggregate(pipeline);
  const counts={active:0,inactive:0,expired:0,restricted:0,total:0,published:0};
  for(const entry of result.counts as {_id:'active'|'inactive'|'expired'|'restricted';total:number;publicCount:number}[]){
    counts[entry._id]=entry.total;
    counts.total+=entry.total;
    counts.published+=entry.publicCount;
  }
  send(res,{items:result.items,counts,total:result.count[0]?.total??0,page:input.page,limit});
});
