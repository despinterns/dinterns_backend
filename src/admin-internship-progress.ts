import {stages,expiringStages} from './internship-lifecycle.js';

export const progressStages={
  'application-review':'Application under review',
  'application-rejected':'Application rejected',
  'rules-pending':'Accept internship rules',
  'offer-letter-pending':'Access offer letter',
  'task-download-pending':'Download internship tasks',
  'tasks-due':'Submit tasks',
  'payment-pending':'Payment pending',
  'payment-refunded':'Payment refunded',
  'submission-review':'Task submission under review',
  'revision-required':'Submit revisions',
  'submission-rejected':'Task submission rejected',
  'review-pending':'Student review pending',
  'certificate-ready':'Certificate available',
  completed:'Completed',
  expired:'Expired',
  other:'Other progress',
} as const;
export type ProgressStage=keyof typeof progressStages;

export function internshipProgress(now=new Date()){
  const isStage=(status:string)=>({$eq:['$internshipStatus',status]});
  const unset=(field:string)=>({$eq:[{$ifNull:['$'+field,null]},null]});
  const canSubmit={$in:['$internshipStatus',[stages.active,stages.revision]]};
  const branches:Array<[unknown,ProgressStage]>=[
    [{$eq:['$applicationStatus','pending']},'application-review'],
    [{$eq:['$applicationStatus','rejected']},'application-rejected'],
    [{$or:[isStage(stages.expired),{$and:[
      {$in:['$internshipStatus',expiringStages]},{$eq:['$applicationStatus','approved']},
      {$ne:['$submissionStatus','approved']},{$not:[{$in:['$certificateStatus',['issued','revoked']]}]},
      {$eq:[{$type:'$deadlineAt'},'date']},{$lte:['$deadlineAt',now]},
    ]}]},'expired'],
    [{$and:[{$or:[canSubmit,isStage(stages.payment)]},{$eq:['$certificatePaymentStatus','refunded']}]},'payment-refunded'],
    [{$or:[isStage(stages.payment),{$and:[canSubmit,{$gt:[{$size:{$cond:[{$isArray:'$submissionDraft.taskLinks'},'$submissionDraft.taskLinks',[]]}},0]},
      {$ne:['$certificatePaymentStatus','paid']},{$not:[unset('taskDocumentAccessedAt')]}]}]},'payment-pending'],
    [isStage(stages.rules),'rules-pending'],
    [{$and:[isStage(stages.active),unset('offerLetterAccessedAt')]},'offer-letter-pending'],
    [{$and:[isStage(stages.active),unset('taskDocumentAccessedAt')]},'task-download-pending'],
    [isStage(stages.active),'tasks-due'],
    [isStage(stages.reviewing),'submission-review'],
    [isStage(stages.revision),'revision-required'],
    [isStage(stages.denied),'submission-rejected'],
    [isStage(stages.review),'review-pending'],
    [isStage(stages.available),'certificate-ready'],
    [isStage(stages.complete),'completed'],
  ];
  return {$switch:{branches:branches.map(([condition,then])=>({case:condition,then})),default:'other'}};
}
