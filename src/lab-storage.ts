import {previousAndroidLab} from './lab-native-curriculum.js';
import mongoose,{Schema} from 'mongoose';
import {randomUUID} from 'node:crypto';
import {config} from './config.js';
import {ensure} from './http.js';
import {initialLabs,oldLabSeeds,labDefinition,type LabDefinition,type LabFiles} from './lab-curriculum.js';
import {settings} from './models.js';

export async function virtualLabsUnderMaintenance(){
  const current=await settings.findOne({key:'main'}).select('virtualLabsMaintenance').lean();
  return current?.virtualLabsMaintenance===true;
}

export async function requireVirtualLabsAvailable(){
  ensure(!await virtualLabsUnderMaintenance(),503,'Virtual Labs are temporarily under maintenance. Please try again later.');
}

export type LabSubmission={files:LabFiles;notes:string;submittedAt:Date;status:'pending'|'approved'|'revision';feedback?:string;checks:{label:string;passed:boolean}[]};
export type LabAttempt={
  _id:mongoose.Types.ObjectId;definition:LabDefinition;accepted:boolean;level:number;finished:boolean;draft:LabFiles;draftSavedAt?:Date;
  previousWorkspace?:{definition:LabDefinition;draft:LabFiles};
  submissions:Partial<Record<number,LabSubmission>>;checkoutLease?:{token:string;until:Date};
};
export type LabAward={attemptId:mongoose.Types.ObjectId;name:string;domain:string;slug?:string;issuedAt:Date;level?:'junior'|'senior';durationMinutes?:number};
export type LabStudent={_id:mongoose.Types.ObjectId;revision:number;active?:LabAttempt;awards:LabAward[];updatedAt?:Date};

let storage:ReturnType<typeof connect>|undefined;
async function connect(){
  const connection=mongoose.createConnection(config.MONGODB_URI2,{dbName:'dinterns_virtual_labs',serverSelectionTimeoutMS:4000,maxPoolSize:10});
  try{
    await connection.asPromise();
    const definitions=connection.model('LabDefinition',new Schema({
      slug:{type:String,unique:true},published:Boolean,definition:Schema.Types.Mixed,revision:Number,
    },{timestamps:true,collection:'definitions'}));
    const awardSchema=new Schema<LabAward>({attemptId:Schema.Types.ObjectId,name:String,domain:String,slug:String,issuedAt:Date,level:String,durationMinutes:Number},{_id:false});
    const students=connection.model<LabStudent>('LabStudent',new Schema<LabStudent>({
      revision:{type:Number,required:true},active:Schema.Types.Mixed,awards:{type:[awardSchema],default:[]},
    },{timestamps:true,minimize:false,collection:'students'}));
    students.schema.index({'active.definition.slug':1,updatedAt:-1,_id:-1});
    await definitions.init();
    await students.createIndexes();
    await definitions.bulkWrite(initialLabs.map(definition=>({updateOne:{filter:{slug:definition.slug},update:{$setOnInsert:{
      slug:definition.slug,published:true,definition,revision:1,
    }},upsert:true}})),{ordered:false});
    const upgrades=initialLabs.flatMap(definition=>{
      const old=oldLabSeeds.find(lab=>lab.slug===definition.slug);
      return old?[{updateOne:{filter:{slug:definition.slug,revision:1,'definition.workspace':old.workspace,'definition.intro':old.intro},
        update:{$set:{definition},$inc:{revision:1}}}}]:[];
    });
    if(upgrades.length)await definitions.bulkWrite(upgrades,{ordered:false});
    // Keep the original slug, visibility and active attempts. Only upgrade stock templates.
    const kotlin=initialLabs.find(item=>item.slug==='android-development');
    if(kotlin){
      const previous=labDefinition.parse(previousAndroidLab);
      for(const published of [true,false]){
        await definitions.updateOne({slug:kotlin.slug,published,
          ...Object.fromEntries(Object.entries({...previous,published}).map(([key,value])=>['definition.'+key,value])),
        },{$set:{definition:{...kotlin,published}},$inc:{revision:1}});
      }
    }
    return {definitions,students};
  }catch(error){await connection.close().catch(()=>{});throw error;}
}

export async function labStorage(){
  ensure(config.MONGODB_URI2,503,'Virtual Labs database has not been configured');
  storage??=connect();
  try{return await storage;}catch{
    storage=undefined;
    ensure(false,503,'Virtual Labs storage is temporarily unavailable');
  }
}

export async function payableLab(userId:string,attemptId:string):Promise<LabAttempt>{
  const {students}=await labStorage();
  const row=await students.findOne({_id:userId,'active._id':new mongoose.Types.ObjectId(attemptId)}).lean<LabStudent|null>();
  ensure(row?.active?.level===2&&!row.active.finished,409,'Complete the Junior Developer level to unlock Senior');
  return row.active;
}

export async function withLabCheckout<T>(userId:string,attemptId:string,action:(attempt:LabAttempt)=>Promise<T>){
  const {students}=await labStorage();
  const token=randomUUID(),attempt=await payableLab(userId,attemptId);
  const filter={_id:new mongoose.Types.ObjectId(userId),'active._id':attempt._id,'active.level':2,'active.finished':false,
    $or:[{'active.checkoutLease':{$exists:false}},{'active.checkoutLease.until':{$lte:new Date()}}]};
  const leased=await students.collection.updateOne(filter,{$set:{'active.checkoutLease':{token,until:new Date(Date.now()+120_000)}},$inc:{revision:1}});
  ensure(leased.modifiedCount,409,'A checkout is already in progress. Check the payment status shortly');
  try{return await action(attempt);}finally{
    await students.collection.updateOne({_id:filter._id,'active._id':attempt._id,'active.checkoutLease.token':token},{$unset:{'active.checkoutLease':1}}).catch(()=>{});
  }
}
