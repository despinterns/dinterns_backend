import type {RequestHandler} from 'express';
import {Types,type PipelineStage} from 'mongoose';
import {z} from 'zod';
import {date,ensure,escaped,noStore,oid,send,string} from './http.js';
import {domains,enrollments,users} from './models.js';
import {internshipProgress,progressStages} from './admin-internship-progress.js';

export async function recipientOptions(){
  const list=await domains.find().select('domainName').sort({domainName:1,_id:1}).lean();
  return {domains:list,progress:Object.entries(progressStages).map(([value,label])=>({value,label}))};
}

const recipientFilters=z.object({
  all:z.literal('1').optional(),q:string(0,100).default(''),page:z.coerce.number().int().min(1).max(10000).default(1),
  role:z.enum(['student','coordinator','employee','admin']).optional(),
  from:date.optional(),to:date.optional(),domain:oid.optional(),
  progress:z.string().refine(value=>Object.hasOwn(progressStages,value),'Invalid internship progress').optional(),
}).strict();
const indiaOffset=330*60_000;

export const recipientsFor=(channel:'mail'|'notification'):RequestHandler=>async(req,res)=>{
  noStore(res);
  const notification=channel==='notification';
  const {all,q,page,role,from,to,domain,progress}=recipientFilters.parse(req.query);
  ensure(!from||!to||from<=to,400,'The signup start date must be before the end date');
  const filter:Record<string,unknown>={email:{$regex:/^[^\s@]+@[^\s@]+\.[^\s@]+$/}};
  if(notification)filter.accountStatus='active';
  if(role)filter.role=role;
  if(q){
    const pattern=new RegExp(escaped(q),'i');
    filter.$or=[{fullName:pattern},{email:pattern}];
  }
  if(from||to)filter.createdAt={
    ...(from?{$gte:new Date(from.getTime()-indiaOffset)}:{}),
    ...(to?{$lt:new Date(to.getTime()+86_400_000-indiaOffset)}:{}),
  };
  const limit=20,offset=(page-1)*limit;
  const pipeline:PipelineStage[]=[{$match:filter}];
  if(domain||progress){
    const matching:PipelineStage.Lookup['$lookup']['pipeline']=[
      ...(domain?[{$match:{domainId:new Types.ObjectId(domain)}}]:[]),
      ...(progress?[{$match:{$expr:{$eq:[internshipProgress(),progress]}}}]:[]),
      {$limit:1},{$project:{_id:1}},
    ];
    pipeline.push({$lookup:{from:enrollments.collection.name,localField:'_id',foreignField:'userId',pipeline:matching,as:'matched'}},
      {$match:{'matched.0':{$exists:true}}});
  }
  if(all){
    if(notification){
      const matches=await users.aggregate([...pipeline,{$project:{_id:1,email:1}},{$limit:10001}]);
      ensure(matches.length<=10000,400,'Narrow the filters to select up to 10,000 users.');
      send(res,matches);
      return;
    }
    const rows=await users.aggregate<{email:string}>([...pipeline,{$project:{_id:0,email:1}}]);
    send(res,rows.map(row=>row.email));
    return;
  }
  const [result]=await users.aggregate<{items:{email:string;fullName:string}[];count:{total:number}[]}>([
    ...pipeline,{$facet:{
      items:[{$sort:{createdAt:-1,_id:-1}},{$skip:offset},{$limit:limit},{$project:{_id:notification?1:0,email:1,fullName:1,...(notification?{role:1}:{})}}],
      count:[{$count:'total'}],
    }},
  ]);
  send(res,{items:result.items,total:result.count[0]?.total??0,page,limit});
};
