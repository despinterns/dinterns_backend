import {randomBytes} from 'node:crypto';
import {paymentTestMode} from './coordinators.js';
import {duplicate} from './http.js';
import {labCertificates,labPayments} from './models.js';
import {labDefinition,type LabDefinition} from './lab-curriculum.js';
import {labStorage,type LabAttempt,type LabAward,type LabStudent} from './lab-storage.js';

export const labCertificateId=/^DI\/LAB\/[A-F0-9]{20}$/;
type AwardDuration=Pick<LabAward,'attemptId'|'domain'|'level'|'durationMinutes'>;
export function labDurationMinutes(definition:Pick<LabDefinition,'tasks'>,level:LabAward['level']='senior'){
  return definition.tasks.slice(0,level==='junior'?2:3).reduce((sum,task)=>sum+task.minutes,0);
}

export function attemptAwardMinutes(award:AwardDuration,attempt?:LabAttempt){
  if(award.durationMinutes!==undefined)return award.durationMinutes;
  if(attempt&&String(attempt._id)===String(award.attemptId)){
    return labDurationMinutes(attempt.definition,award.level??'junior');
  }
}

export async function resolveLabAwardMinutes(award:AwardDuration,attempt?:LabAttempt){
  const minutes=attemptAwardMinutes(award,attempt);
  if(minutes!==undefined)return minutes;
  const {definitions}=await labStorage();
  const matches=await definitions.find({'definition.title':award.domain}).select('definition').limit(2).lean();
  if(matches.length!==1)return;
  const parsed=labDefinition.safeParse(matches[0].definition);
  if(parsed.success)return labDurationMinutes(parsed.data,award.level??'junior');
}

export function labDurationFields(durationMinutes?:number){
  return durationMinutes===undefined?{}:{durationMinutes,hours:durationMinutes/60};
}

export async function legacyVerifiedLabMinutes(userId:LabAward['attemptId'],attemptId:LabAward['attemptId'],domain:string){
  const {students}=await labStorage();
  const row=await students.findById(userId).select('active._id active.definition awards').lean<Pick<LabStudent,'active'|'awards'>|null>();
  const award=row?.awards.find(item=>item.level==='senior'&&String(item.attemptId)===String(attemptId));
  return resolveLabAwardMinutes(award??{attemptId,domain,level:'senior'},row?.active);
}

export async function saveVerifiedLabMinutes(attemptId:LabAward['attemptId'],durationMinutes:number){
  await labCertificates.updateOne({attemptId,durationMinutes:{$exists:false}},{$set:labDurationFields(durationMinutes)});
  return (await labCertificates.findOne({attemptId}).select('durationMinutes').lean())?.durationMinutes;
}

export async function syncLabCertificate(userId:LabAward['attemptId'],award:LabAward,durationMinutes?:number){
  const payment=await labPayments.findOne({userId,labAttemptId:award.attemptId,status:'paid',testMode:paymentTestMode()}).select('_id testMode').lean();
  if(!payment)return null;
  try{
    const certificate=await labCertificates.findOneAndUpdate({attemptId:award.attemptId},{$setOnInsert:{
      attemptId:award.attemptId,userId,paymentId:payment._id,certificateId:'DI/LAB/'+randomBytes(10).toString('hex').toUpperCase(),
      candidateName:award.name,domainName:award.domain,...labDurationFields(durationMinutes),issueDate:award.issuedAt,status:'issued',testMode:payment.testMode,
    }},{upsert:true,new:true}).lean();
    if(certificate&&certificate.durationMinutes===undefined&&durationMinutes!==undefined){
      certificate.durationMinutes=await saveVerifiedLabMinutes(award.attemptId,durationMinutes);
    }
    return certificate;
  }catch(error){
    if(!duplicate(error,'attemptId'))throw error;
    return labCertificates.findOne({attemptId:award.attemptId}).lean();
  }
}
