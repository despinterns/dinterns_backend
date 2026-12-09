import multer from 'multer';
import {ensure,HttpError} from './http.js';
import {supportScreenshots,transaction} from './models.js';
import {fetchSupportScreenshot,removeSupportScreenshot,uploadSupportScreenshot,validateAsset} from './storage.js';

const upload=multer({
  storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024+1,files:3,fields:8,fieldSize:20_000,parts:12},
}).array('screenshots',3);
export const parseScreenshots:import('express').RequestHandler=(req,res,next)=>{
  if(!req.is('multipart/form-data'))return next();
  upload(req,res,error=>{
    if(error instanceof multer.MulterError){
      if(error.code==='LIMIT_FILE_SIZE')return next(new HttpError(413,'Each screenshot must be 5 MB or smaller.'));
      if(error.code==='LIMIT_FILE_COUNT'||error.code==='LIMIT_UNEXPECTED_FILE'){
        return next(new HttpError(400,'Attach up to three screenshots.'));
      }
    }
    next(error);
  });
};

const cloudId=(id:unknown)=>'dinterns/support-screenshots/'+String(id);
export async function createTicketWithScreenshots<T extends {_id:unknown}>(files:Express.Multer.File[],create:()=>Promise<T>){
  for(const file of files)validateAsset(file,false);
  const ids:unknown[]=[];
  try{
    for(const file of files){
      const screenshot=await supportScreenshots.create({deleteAfter:new Date(Date.now()+60*60_000)});
      ids.push(screenshot._id);
      const format=await uploadSupportScreenshot(file,cloudId(screenshot._id));
      await supportScreenshots.updateOne({_id:screenshot._id},{$set:{format}});
    }
    return await transaction(async()=>{
      const ticket=await create();
      if(ids.length){
        const result=await supportScreenshots.updateMany({_id:{$in:ids},ticketId:{$exists:false},deleting:{$ne:true}},
          {$set:{ticketId:ticket._id},$unset:{deleteAfter:1}});
        ensure(result.modifiedCount===ids.length,409,'Screenshot uploads expired. Send the request again.');
      }
      return ticket;
    });
  }catch(error){
    if(ids.length)await supportScreenshots.updateMany({_id:{$in:ids},ticketId:{$exists:false}},
      {$set:{deleteAfter:new Date(Date.now()+60_000)}}).catch(()=>{});
    throw error;
  }
}

export function screenshotExpiry(closedAt:Date){
  const offset=330*60_000;
  const date=new Date(closedAt.getTime()+offset);
  const day=date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth()+2);
  const lastDay=new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth()+1,0)).getUTCDate();
  date.setUTCDate(Math.min(day,lastDay));
  return new Date(date.getTime()-offset);
}

export async function viewSupportScreenshot(ticketId:string,id:string){
  const screenshot=await supportScreenshots.findOne({_id:id,ticketId,deleting:{$ne:true}}).lean();
  ensure(screenshot,404,'Screenshot not found');
  return {format:screenshot.format,bytes:await fetchSupportScreenshot(cloudId(id),screenshot.format)};
}

async function deleteScreenshot(id:unknown,now:Date){
  const filter={_id:id,deleteAfter:{$lte:now},$or:[{deleteLease:{$exists:false}},{deleteLease:{$lte:now}}]};
  const deleteLease=new Date(now.getTime()+60_000);
  const row=await supportScreenshots.findOneAndUpdate(filter,{$set:{deleting:true,deleteLease}});
  if(!row)return false;
  try{
    await removeSupportScreenshot(cloudId(id));
    await supportScreenshots.deleteOne({_id:id,deleteLease});
    return true;
  }catch(error){
    await supportScreenshots.updateOne({_id:id,deleteLease},{$unset:{deleteLease:1}});
    throw error;
  }
}
export async function deleteTicketScreenshot(ticketId:string,id:string){
  const now=new Date();
  const result=await supportScreenshots.updateOne({_id:id,ticketId},{$set:{deleteAfter:now,deleting:true}});
  ensure(result.matchedCount,404,'Screenshot not found');
  ensure(await deleteScreenshot(id,now),409,'Screenshot deletion is already in progress.');
}
export async function cleanSupportScreenshots(now:Date){
  const due=await supportScreenshots.find({deleteAfter:{$lte:now},$or:[{deleteLease:{$exists:false}},{deleteLease:{$lte:now}}]})
    .sort({deleteAfter:1}).limit(20).select('_id').lean();
  const results=await Promise.allSettled(due.map(row=>deleteScreenshot(row._id,now)));
  if(results.some(result=>result.status==='rejected'))throw new Error('Support screenshot cleanup failed');
}
