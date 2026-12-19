import mongoose,{type PipelineStage} from 'mongoose';
import {z} from 'zod';
import {certificates,enrollments,examCertificates,examPayments,labCertificates,labPayments,payments,reviews,siteReviews,submissions} from './models.js';
import {paymentTestMode} from './coordinators.js';
import {stages} from './internship-lifecycle.js';
import {legacySiteReview} from './review-workflow.js';
import {httpsLink,type PortfolioContent} from './portfolio-policy.js';

export const credentialType=z.enum(['internship','lab','exam']);
type Kind=z.infer<typeof credentialType>;
export const credentialQuery=z.object({
  page:z.coerce.number().int().min(1).max(10000).default(1),
  type:credentialType.optional(),
});
export type Credential={id:string;name:string;type:Kind;issueDate:Date};
const stores={
  internship:{model:certificates,payment:payments,title:'domainName'},
  lab:{model:labCertificates,payment:labPayments,title:'domainName'},
  exam:{model:examCertificates,payment:examPayments,title:'examName'},
};

type CredentialStage=PipelineStage.Match|PipelineStage.Lookup|PipelineStage.Project;
function source(kind:Kind,userId:mongoose.Types.ObjectId,selection?:PortfolioContent['credentials'],ownerView=false):CredentialStage[]{
  const {payment,title}=stores[kind];
  const mode=paymentTestMode(),modeFilter=mode?{testMode:true}:{testMode:{$in:[false,null]}};
  const scopes:CredentialStage[]=[
    {$match:{userId,status:'issued',certificateId:/^DI\/(?:[A-Z0-9]{2,8}\/\d{6}|EXAM\/[A-F0-9]{16}|LAB\/[A-F0-9]{20})$/,
      paymentId:{$type:'objectId'},issueDate:{$type:'date'},...(kind==='internship'?{}:{testMode:mode})}},
    ...(selection?[{$match:{certificateId:{[selection.all?'$nin':'$in']:selection.ids}}}]:[]),
    {$lookup:{from:payment.collection.name,localField:'paymentId',foreignField:'_id',pipeline:[
      {$match:{userId,status:'paid',...modeFilter}},{$project:{_id:1}},
    ],as:'paid'}},
    {$match:{'paid.0':{$exists:true}}},
  ];
  if(kind==='exam')scopes.push(
    {$lookup:{from:siteReviews.collection.name,localField:'userId',foreignField:'userId',pipeline:[{$project:{_id:1}}],as:'reviews'}},
    {$lookup:{from:reviews.collection.name,localField:'userId',foreignField:'userId',pipeline:[{$match:legacySiteReview},{$limit:1},{$project:{_id:1}}],as:'legacyReviews'}},
    {$match:{$or:[{requiresSiteReview:{$ne:true}},{'reviews.0':{$exists:true}},{'legacyReviews.0':{$exists:true}}]}},
  );
  const ref={internship:'$enrollmentId',lab:'$attemptId',exam:'$examId'}[kind];
  return [...scopes,{$project:{_id:0,id:'$certificateId',name:'$'+title,type:{$literal:kind},issueDate:1,...(ownerView?{ref}:{})}}];
}

// Owner-only download references must never be projected into public portfolios.
export async function dashboardCredentials(owner:unknown){
  const userId=new mongoose.Types.ObjectId(String(owner));
  const pipeline=(kind:Kind)=>source(kind,userId,undefined,true);
  return certificates.aggregate<Credential&{ref:mongoose.Types.ObjectId}>([
    ...pipeline('internship'),
    {$unionWith:{coll:examCertificates.collection.name,pipeline:pipeline('exam')}},
    {$unionWith:{coll:labCertificates.collection.name,pipeline:pipeline('lab')}},
    {$sort:{issueDate:-1,id:1}},
  ]);
}

function credentialListing(owner:unknown,type?:Kind,selection?:PortfolioContent['credentials']){
  const ownerId=new mongoose.Types.ObjectId(String(owner));
  const [first,...rest]:Kind[]=type?[type]:['internship','lab','exam'];
  return stores[first].model.aggregate<Credential>([
    ...source(first,ownerId,selection),
    ...rest.map(kind=>({$unionWith:{coll:stores[kind].model.collection.name,pipeline:source(kind,ownerId,selection)}})),
    {$set:{priority:{$let:{vars:{position:{$indexOfArray:[selection?.order??[],'$id']}},
      in:{$cond:[{$lt:['$$position',0]},1000,'$$position']}}}}},
    {$sort:{priority:1,issueDate:-1,id:1}},
    {$unset:'priority'},
  ]);
}
export async function portfolioCredentials(owner:unknown,page:number,type?:Kind,selection?:PortfolioContent['credentials']){
  const items=await credentialListing(owner,type,selection).skip((page-1)*12).limit(13);
  return {items:items.slice(0,12),more:items.length>12};
}
export function portfolioExportCredentials(owner:unknown,selection:PortfolioContent['credentials']){
  return credentialListing(owner,undefined,selection).cursor({batchSize:32});
}
export async function qualifyingInternship(owner:unknown,{excluded,required,completedAfter}:{
  excluded?:string;required?:string;completedAfter?:Date;
}={}){
  const userId=new mongoose.Types.ObjectId(String(owner));
  const [row]=await enrollments.aggregate<{id:string}>([
    {$match:{userId,internshipStatus:stages.complete,submissionStatus:'approved',certificateStatus:'issued',
      certificatePaymentStatus:'paid',completedAt:{$type:'date',...(completedAfter?{$gt:completedAfter}:{})}}},
    {$sort:{completedAt:-1,_id:-1}},
    {$lookup:{from:certificates.collection.name,localField:'_id',foreignField:'enrollmentId',pipeline:[
      ...source('internship',userId),
      ...(excluded?[{$match:{id:{$ne:excluded}}}]:required?[{$match:{id:required}}]:[]),
    ],as:'cert'}},
    {$unwind:'$cert'},{$limit:1},{$replaceWith:'$cert'},
  ]);
  return row?.id;
}
export async function approvedProjects(owner:unknown){
  const userId=new mongoose.Types.ObjectId(String(owner));
  const rows=await submissions.aggregate<{_id:mongoose.Types.ObjectId;domainName:string;taskLinks:string[]}>([
    {$match:{userId,status:'approved'}},{$sort:{reviewedAt:-1,_id:-1}},
    {$lookup:{from:enrollments.collection.name,localField:'enrollmentId',foreignField:'_id',pipeline:[
      {$match:{userId,submissionStatus:'approved'}},{$project:{domainName:1,latestSubmissionId:1}},
    ],as:'enrollment'}},
    {$unwind:'$enrollment'},{$match:{$expr:{$eq:['$_id','$enrollment.latestSubmissionId']}}},
    {$limit:24},{$project:{domainName:'$enrollment.domainName',taskLinks:1}},
  ]);
  return rows.flatMap(row=>row.taskLinks.flatMap((url,index)=>{
    if(!httpsLink.safeParse(url).success)return [];
    const host=new URL(url).hostname.toLowerCase();
    const repo=['github.com','gitlab.com','bitbucket.org','www.github.com'].includes(host);
    return [{key:String(row._id)+'-'+index,title:(row.domainName+' project '+(index+1)).slice(0,80),
      repo:repo?url:'',demo:repo?'':url,description:'',stack:'',visible:false}];
  }));
}
