import {Router} from 'express';
import type {PipelineStage} from 'mongoose';
import {z} from 'zod';
import {ensure,escaped,key,noStore,pagination,send} from './http.js';
import {certificates,certificateDatePayments,enrollments,examCertificates,examPayments,labPayments,payments,portfolioPayments,users} from './models.js';
import {adminReconcile} from './payments.js';

const kinds=['internship','skill','date-edit','virtual-lab','portfolio'] as const;
type PaymentKind=typeof kinds[number];
const sources={
  internship:payments,
  skill:examPayments,
  'date-edit':certificateDatePayments,
  'virtual-lab':labPayments,
  portfolio:portfolioPayments,
};
const completed=['paid','needs_review'];
const indiaOffset=330*60_000;
const filters=pagination.extend({
  status:z.enum(['','successful','created','pending','paid','needs_review','failed','cancelled','refunded']).default('successful'),
  kind:z.enum(['',...kinds]).default(''),
  paymentMode:z.enum(['','live','test']).default(''),
});

type SourceStage=PipelineStage.Match|PipelineStage.Set|PipelineStage.Lookup|PipelineStage.Project;

function source(kind:PaymentKind,match:Record<string,unknown>,dates?:Record<string,Date>):SourceStage[]{
  const skill=kind==='skill';
  const certificatePayment=kind!=='virtual-lab'&&kind!=='portfolio';
  const certificateLink=skill?{localField:'_id',foreignField:'paymentId'}:
    kind==='date-edit'?{localField:'certificateRecordId',foreignField:'_id'}:{localField:'enrollmentId',foreignField:'enrollmentId'};
  return [
    {$match:match},
    {$set:{transactionDate:{$ifNull:['$verifiedAt',{$ifNull:['$refundedAt','$createdAt']}]}}},
    ...(dates?[{$match:{transactionDate:dates}}]:[]),
    ...(!skill&&certificatePayment?[{$lookup:{from:enrollments.collection.name,localField:'enrollmentId',foreignField:'_id',
      pipeline:[{$project:{domainName:1,studentInternshipId:1,certificateStatus:1,'applicationDetails.fullName':1}}],as:'enrollment'}}]:[]),
    ...(certificatePayment?[{$lookup:{from:(skill?examCertificates:certificates).collection.name,...certificateLink,
      pipeline:[{$project:{certificateId:1,status:1,issueDate:1,candidateName:1,domainName:1,examName:1}}],as:'certificate'}}]:[]),
    {$lookup:{from:users.collection.name,localField:'userId',foreignField:'_id',
      pipeline:[{$project:{fullName:1,email:1}}],as:'payer'}},
    {$set:{enrollment:{$first:{$ifNull:['$enrollment',[]]}},certificate:{$first:{$ifNull:['$certificate',[]]}},payer:{$first:'$payer'}}},
    {$project:{
      kind:{$literal:kind},status:1,amountInPaise:1,currency:1,testMode:1,transactionDate:1,
      createdAt:1,verifiedAt:1,gatewayOrderId:1,gatewayPaymentId:1,refundAmount:1,refundedAt:1,labAttemptId:1,plan:1,labPromoCode:1,
      portfolioSlug:1,accessUntil:1,
      promoCode:1,originalAmountInPaise:1,previousStartDate:1,previousEndDate:1,startDate:1,endDate:1,
      candidateName:{$ifNull:['$candidateName','$certificate.candidateName','$enrollment.applicationDetails.fullName','$payer.fullName']},
      payerEmail:'$payer.email',
      programName:kind==='portfolio'?{$literal:'No Restriction portfolio'}:skill?{$ifNull:['$examName','$certificate.examName']}:{$ifNull:['$domainName','$certificate.domainName','$enrollment.domainName']},
      studentInternshipId:{$ifNull:['$studentInternshipId','$enrollment.studentInternshipId']},
      certificateId:'$certificate.certificateId',
      certificateStatus:{$ifNull:['$certificate.status','$enrollment.certificateStatus']},
      certificateIssueDate:'$certificate.issueDate',
    }},
  ];
}

function combined(selected:readonly PaymentKind[],match:Record<string,unknown>,dates?:Record<string,Date>){
  const [first,...others]=selected;
  const pipeline:PipelineStage[]=[
    ...source(first,match,dates),
    ...others.map((kind):PipelineStage.UnionWith=>({$unionWith:{coll:sources[kind].collection.name,pipeline:source(kind,match,dates)}})),
  ];
  return {collection:sources[first],pipeline};
}

export const adminPayments=Router();
adminPayments.use((_req,res,next)=>{noStore(res);next();});
adminPayments.get('/',async(req,res)=>{
  const input=filters.parse(req.query);
  const match:Record<string,unknown>={};
  if(input.status)match.status=input.status==='successful'?{$in:completed}:input.status;
  if(input.paymentMode)match.testMode=input.paymentMode==='test'?true:{$ne:true};
  const dates=input.from||input.to?{
    ...(input.from?{$gte:new Date(input.from.getTime()-indiaOffset)}:{}),
    ...(input.to?{$lt:new Date(input.to.getTime()+86_400_000-indiaOffset)}:{}),
  }:undefined;
  const {collection,pipeline}=combined(input.kind?[input.kind]:kinds,match,dates);
  if(input.q){
    const expression=new RegExp(escaped(input.q),'i');
    pipeline.push({$match:{$or:['candidateName','payerEmail','studentInternshipId','programName','certificateId','gatewayOrderId','gatewayPaymentId','promoCode','portfolioSlug']
      .map(field=>({[field]:expression}))}});
  }
  const limit=20,sort=input.sort==='oldest'?1:-1;
  pipeline.push({$facet:{
    items:[{$sort:{transactionDate:sort,_id:sort}},{$skip:(input.page-1)*limit},{$limit:limit}],
    count:[{$count:'total'}],
  }});
  const [result]=await collection.aggregate<{items:Record<string,unknown>[];count:{total:number}[]}>(pipeline);
  send(res,{items:result.items,total:result.count[0]?.total??0,page:input.page,limit});
});
adminPayments.get('/:id',async(req,res)=>{
  const id=new payments.base.Types.ObjectId(key(req));
  const {collection,pipeline}=combined(kinds,{_id:id});
  const [item]=await collection.aggregate(pipeline);
  ensure(item,404,'Payment not found');
  send(res,item);
});
adminPayments.post('/:id/reconcile',adminReconcile);
