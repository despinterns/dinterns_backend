import {randomBytes} from 'node:crypto';
import {paymentTestMode} from './coordinators.js';
import {duplicate} from './http.js';
import {labCertificates,labPayments} from './models.js';
import type {LabAward} from './lab-storage.js';

export const labCertificateId=/^DI\/LAB\/[A-F0-9]{20}$/;
export const juniorLabHours=4,seniorLabHours=6;

export async function syncLabCertificate(userId:LabAward['attemptId'],award:LabAward){
  const payment=await labPayments.findOne({userId,labAttemptId:award.attemptId,status:'paid',testMode:paymentTestMode()}).select('_id testMode').lean();
  if(!payment)return null;
  try{
    return await labCertificates.findOneAndUpdate({attemptId:award.attemptId},{$setOnInsert:{
      attemptId:award.attemptId,userId,paymentId:payment._id,certificateId:'DI/LAB/'+randomBytes(10).toString('hex').toUpperCase(),
      candidateName:award.name,domainName:award.domain,hours:seniorLabHours,issueDate:award.issuedAt,status:'issued',testMode:payment.testMode,
    }},{upsert:true,new:true}).lean();
  }catch(error){
    if(!duplicate(error,'attemptId'))throw error;
    return labCertificates.findOne({attemptId:award.attemptId}).lean();
  }
}
