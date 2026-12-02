import type {PipelineStage} from 'mongoose';
import {enrollments,examAttempts} from './models.js';

export function applicantCounts():PipelineStage[]{
  return participationCount(enrollments.collection.name,'domainId','applicantCount',{});
}

export function examTakerCounts():PipelineStage[]{
  return participationCount(examAttempts.collection.name,'examId','examTakerCount',{active:false,submittedAt:{$type:'date'}});
}

function participationCount(collection:string,foreignField:string,countField:string,extraFilter:Record<string,unknown>):PipelineStage[]{
  return [
    {$lookup:{
      from:collection,localField:'_id',foreignField,pipeline:[
        {$match:{userId:{$type:'objectId'},...extraFilter}},
        {$group:{_id:'$userId'}},{$count:'total'},
      ],as:'participation',
    }},
    {$set:{[countField]:{$ifNull:[{$first:'$participation.total'},0]}}},
    {$unset:'participation'},
  ];
}
