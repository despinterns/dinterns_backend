import {Router} from 'express';
import {z} from 'zod';
import {duplicate,send} from './http.js';
import {
  adminSectionReads,certificates,certificateDatePayments,coordinatorApplications,domains,enrollments,examCertificates,
  examPayments,labPayments,examinations,notifications,payments,promos,reviews,settings,siteReviews,submissions,supportMailMessages,tickets,users,
} from './models.js';

export async function initializeAdminActivity(){
  const key='admin-activity';
  try{
    const row=await settings.findOneAndUpdate({key},{$setOnInsert:{adminActivitySince:new Date()}},{upsert:true,new:true,timestamps:false}).lean();
    return row!.adminActivitySince as Date;
  }catch(error){
    if(!duplicate(error,'key'))throw error;
    return (await settings.findOne({key}).lean())!.adminActivitySince as Date;
  }
}

const sources={
  applications:[{model:enrollments}],
  submissions:[{model:submissions}],
  users:[{model:users}],
  domains:[{model:domains}],
  examinations:[{model:examinations}],
  reviews:[{model:reviews},{model:siteReviews}],
  support:[{model:tickets}],
  'support-mails':[{model:supportMailMessages,filter:{direction:'incoming'}}],
  notifications:[{model:notifications,owner:true,filter:{href:{$ne:'/admin/virtual-labs'}}}],
  'virtual-labs':[{model:notifications,owner:true,filter:{href:'/admin/virtual-labs'}}],
  payments:[{model:payments,date:'verifiedAt'},{model:examPayments,date:'verifiedAt'},{model:certificateDatePayments,date:'verifiedAt'},{model:labPayments,date:'verifiedAt'}],
  promos:[{model:promos}],
  certificates:[{model:certificates},{model:examCertificates}],
  coordinators:[{model:coordinatorApplications}],
};
type Section=keyof typeof sources;
const sections=Object.keys(sources) as Section[];
type ActivitySource={model:typeof users;date?:string;filter?:Record<string,unknown>;owner?:boolean};

export const adminActivity=Router();
adminActivity.get('/',async(req,res)=>{
  const through=new Date(),adminId=req.account._id;
  const [baseline,reads]=await Promise.all([
    initializeAdminActivity(),adminSectionReads.find({adminId}).select('section seenThrough').lean(),
  ]);
  const checkpoints=new Map(reads.map(row=>[row.section,row.seenThrough]));
  const pairs=await Promise.all(sections.map(async section=>{
    const after=checkpoints.get(section)??baseline;
    const entries:ActivitySource[]=sources[section];
    const found=await Promise.all(entries.map(({model,date='createdAt',filter,owner})=>model.exists({
      ...filter,...(owner?{userId:adminId}:{}),[date]:{$gt:after,$lte:through},
    })));
    return [section,found.some(Boolean)] as const;
  }));
  send(res,{through,sections:Object.fromEntries(pairs)});
});
adminActivity.patch('/',async(req,res)=>{
  const {section,through}=z.object({section:z.enum(sections),through:z.iso.datetime()}).strict().parse(req.body);
  const filter={adminId:req.account._id,section},seenThrough=new Date(Math.min(Date.parse(through),Date.now()));
  try{await adminSectionReads.updateOne(filter,{$max:{seenThrough}},{upsert:true});}
  catch(error){
    if(!duplicate(error))throw error;
    await adminSectionReads.updateOne(filter,{$max:{seenThrough}});
  }
  send(res,{seenThrough});
});
