import type {Request,Response} from 'express';
import {z} from 'zod';
import {certificates,certificateVersions,offerLetters,payments,transaction,type CertificatePerformance} from './models.js';
import {audit,candidateName,ensure,key,notify,send} from './http.js';
import {queueMail} from './email.js';

export const certificateDateFeePaise=1900;
const studentNameCorrection='Student name correction';

export async function studentNameEditUsed(enrollmentId:unknown,studentNameEditedAt?:Date){
  return Boolean(studentNameEditedAt||await certificateVersions.exists({
    enrollmentId,correctionReason:studentNameCorrection,reissuedBy:{$exists:false},
  }));
}

export async function editableCertificate(enrollmentId:string,userId:string){
  const certificate=await certificates.findOne({enrollmentId,userId,status:'issued'});
  ensure(certificate,404,'An issued certificate is required');
  ensure(await payments.exists({_id:certificate.paymentId,userId,status:'paid'}),409,'A verified certificate payment is required');
  return certificate;
}

export function sameDate(left:Date,right:Date){return left.getTime()===right.getTime();}

export function shiftCalendarMonth(date:Date,offset:1|-1){
  const shifted=new Date(date);
  const targetMonth=date.getUTCMonth()+offset;
  shifted.setUTCMonth(targetMonth+1,0);
  shifted.setUTCDate(Math.min(date.getUTCDate(),shifted.getUTCDate()));
  return shifted;
}

export function validateCertificateDates(startDate:Date,endDate:Date){
  // At month boundaries either date can be the one the student chose.
  ensure(sameDate(endDate,shiftCalendarMonth(startDate,1))||sameDate(startDate,shiftCalendarMonth(endDate,-1)),
    400,'The certificate dates must be one calendar month apart.');
}

export async function reviseCertificate(certificate:Awaited<ReturnType<typeof editableCertificate>>,
  changes:{candidateName?:string;startDate?:Date;endDate?:Date;performance?:CertificatePerformance},reason:string,reference?:string,actorId?:string){
  const { _id,createdAt,updatedAt,revokedAt,revocationReason,studentNameEditedAt,...previous }=certificate.toObject();
  const revised={...changes,...(changes.endDate?{recommendationIssueDate:changes.endDate}:{}),issueDate:changes.endDate??certificate.issueDate,documentVersion:certificate.documentVersion+1,correctionReason:reason};
  const nameEdit=!actorId&&changes.candidateName&&reason===studentNameCorrection?{studentNameEditedAt:new Date()}:{};
  const result=await certificates.updateOne({_id,status:'issued',documentVersion:certificate.documentVersion},{$set:{...revised,...nameEdit}});
  ensure(result.modifiedCount,409,'The certificate changed. Refresh and try again.');
  await certificateVersions.updateOne({enrollmentId:certificate.enrollmentId,documentVersion:certificate.documentVersion,status:'issued'},{$set:{status:'superseded'}});
  await certificateVersions.create({...previous,...revised});
  if(changes.startDate)await offerLetters.updateOne({enrollmentId:certificate.enrollmentId},{$set:{issueDate:changes.startDate}});
  await notify(certificate.userId,'Certificate updated','Your updated certificate is ready to download.','/student/internships/'+certificate.enrollmentId);
  await queueMail(certificate.userId,'certificates','Your updated DInterns certificate is ready',{lines:['Your revised '+certificate.domainName+' certificate is ready to download.','Certificate ID: '+certificate.certificateId],href:'/student/internships/'+certificate.enrollmentId,action:'View Internship Documents'});
  await audit(actorId??certificate.userId,actorId?'certificate.admin_edit':'certificate.student_edit',_id,{version:revised.documentVersion,reason,reference});
}

export async function changeCertificateName(req:Request,res:Response){
  const input=z.object({candidateName}).strict().parse(req.body);
  const updated=await transaction(async()=>{
    const certificate=await editableCertificate(key(req),req.account._id);
    if(certificate.candidateName===input.candidateName)return false;
    ensure(!await studentNameEditUsed(certificate.enrollmentId,certificate.studentNameEditedAt),409,
      'You have already used your free name change. Contact support for another correction.');
    await reviseCertificate(certificate,input,studentNameCorrection);
    return true;
  });
  send(res,{updated});
}
