import {certificates,certificateVersions,transaction} from './models.js';

export const studentNameCorrection='Student name correction';
const lifetime=15*86_400_000;

// Called inside the reissue transaction. Repair older one-use name edits before
// deleting any history, as these were originally recorded only on a version.
export async function retainPreviousVersion(enrollmentId:unknown,current:number,replacedAt:Date){
  const history={enrollmentId,documentVersion:{$lt:current}};
  const correction=await certificateVersions.findOne({...history,correctionReason:studentNameCorrection,
    reissuedBy:{$exists:false}}).select('createdAt').lean();
  if(correction)await certificates.updateOne({enrollmentId,studentNameEditedAt:null},
    {$set:{studentNameEditedAt:correction.createdAt??replacedAt}},{timestamps:false});

  await certificateVersions.deleteMany({enrollmentId,documentVersion:{$lt:current-1}});
  // A revoked copy stays revoked in the history.
  const previous={enrollmentId,documentVersion:current-1};
  await certificateVersions.updateOne({...previous,status:'issued'},{$set:{status:'superseded'}},{timestamps:false});
  await certificateVersions.updateOne({...previous,replacedAt:null},{$set:{replacedAt}},{timestamps:false});
}

export async function cleanCertificateHistory(now:Date){
  // Backfill old history in bounded batches. The new version's creation time
  // reflects the actual replacement even for backdated or revoked certificates.
  const legacy=await certificateVersions.aggregate([
    {$match:{replacedAt:null,status:{$in:['superseded','revoked']}}},
    {$group:{_id:'$enrollmentId',oldest:{$min:'$documentVersion'}}},
    {$lookup:{from:'certificates',localField:'_id',foreignField:'enrollmentId',as:'live'}},
    {$match:{$expr:{$lt:['$oldest',{$first:'$live.documentVersion'}]}}},
    {$limit:250},{$project:{_id:1}},
  ]);
  for(const {_id:enrollmentId} of legacy){
    await transaction(async()=>{
      const live=await certificates.findOne({enrollmentId}).select('documentVersion').lean();
      if(!live?.documentVersion)return;
      const latest=await certificateVersions.findOne({enrollmentId,documentVersion:live.documentVersion}).select('createdAt').lean();
      await retainPreviousVersion(enrollmentId,live.documentVersion,latest?.createdAt??now);
    });
  }
  await certificateVersions.deleteMany({replacedAt:{$lte:new Date(now.getTime()-lifetime)},status:{$in:['superseded','revoked']}});
}
