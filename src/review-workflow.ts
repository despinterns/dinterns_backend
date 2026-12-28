import {Router} from 'express';
import type {PipelineStage} from 'mongoose';
import {z} from 'zod';
import {duplicate,ensure,noStore,send,string} from './http.js';
import {certificates,enrollments,examCertificates,reviews,settings,siteReviews} from './models.js';
import {stages} from './internship-lifecycle.js';

const ratingFields={
  rating:z.coerce.number().int().min(1).max(5),suggestions:string(0,2000).default(''),consent:z.boolean().optional(),
};
// Older clients sent an explicit choice. Never infer permission for historical records.
function withPublicationMode<T extends {consent?:boolean}>(input:T){
  return {...input,adminManaged:input.consent===undefined};
}
export const programReviewForm=z.object({...ratingFields,experience:string(5,2000)}).strict().transform(withPublicationMode);
const siteReviewForm=z.object({...ratingFields,text:string(5,2000)}).strict().transform(withPublicationMode);
export const legacySiteReview={kind:{$ne:'program'}};

export async function hasSiteReview(userId:unknown){
  const [site,legacy]=await Promise.all([siteReviews.exists({userId}),reviews.exists({userId,...legacySiteReview})]);
  return Boolean(site||legacy);
}

export const studentSiteReview=Router();
studentSiteReview.post('/',async(req,res)=>{
  const input=siteReviewForm.parse(req.body),userId=req.account._id;
  if(await hasSiteReview(userId))return send(res,{submitted:true});
  const [internship,exam]=await Promise.all([
    enrollments.exists({userId,internshipStatus:{$in:[stages.review,stages.available,stages.complete]},certificatePaymentStatus:'paid'}),
    examCertificates.exists({userId,status:'issued'}),
  ]);
  ensure(internship||exam,409,'Unlock a certificate before submitting your site review');
  try{await siteReviews.create({...input,userId,displayName:req.account.fullName,moderation:'pending'});}
  catch(error){if(!duplicate(error,'userId'))throw error;}
  send(res,{submitted:true},201);
});

const publishableReview={$or:[{consent:true},{adminManaged:true,consent:{$exists:false}}]};
const publicFilter={moderation:'approved',$or:[...publishableReview.$or,
  {anonymousId:{$type:'string'},anonymousText:{$type:'string'}},
]};
// Project only the checked excerpt. Never return the original ID, domain or timestamp for anonymous reviews.
const anonymous={$eq:[{$type:'$anonymousId'},'string']};
const publicFields={
  _id:{$cond:[anonymous,'$anonymousId','$_id']},
  displayName:{$cond:[anonymous,'Anonymous student','$displayName']},
  domainName:{$cond:[anonymous,'$REMOVE','$domainName']},
  createdAt:{$cond:[anonymous,'$REMOVE','$createdAt']},
  text:{$cond:[anonymous,'$anonymousText','$text']},rating:1,verified:{$literal:true},
};
function legacyOrProgram(program:boolean):Array<PipelineStage.Match|PipelineStage.Lookup|PipelineStage.Project>{
  return [
    {$match:{...publicFilter,kind:program?'program':legacySiteReview.kind}},
    {$lookup:{from:certificates.collection.name,localField:'enrollmentId',foreignField:'enrollmentId',
      pipeline:[{$match:{status:'issued'}},{$project:{_id:1}}],as:'certificate'}},
    {$match:{'certificate.0':{$exists:true}}},
    {$project:{displayName:1,domainName:1,rating:1,text:1,createdAt:1,anonymousId:1,anonymousText:1}},
  ];
}
export const publicReviews=Router();
publicReviews.get('/',async(req,res)=>{
  noStore(res);
  const {page,limit,kind}=z.object({
    page:z.coerce.number().int().min(1).max(1000).default(1),
    limit:z.coerce.number().int().min(1).max(50).default(9),kind:z.enum(['site','program']).default('site'),
  }).parse(req.query);
  const program=kind==='program';
  const visibility=await settings.findOne({key:'main'}).select('showPublicReviews showProgramReviews showReviewCount').lean();
  if((program?visibility?.showProgramReviews:visibility?.showPublicReviews)===false)return send(res,{visible:false,items:[],average:0,total:0,page,limit});
  const source:PipelineStage[]=program?legacyOrProgram(true):[
    {$match:publicFilter},{$unionWith:{coll:reviews.collection.name,pipeline:legacyOrProgram(false)}},
  ];
  const [{items,stats}]=await (program?reviews:siteReviews).aggregate([
    ...source,{$facet:{
      items:[{$sort:{createdAt:-1,_id:-1}},{$skip:(page-1)*limit},{$limit:limit},{$project:publicFields}],
      stats:[{$group:{_id:null,average:{$avg:'$rating'},total:{$sum:1}}}],
    }},
  ]);
  send(res,{visible:true,showReviewCount:visibility?.showReviewCount!==false,items,average:stats[0]?.average??0,total:stats[0]?.total??0,page,limit});
});
