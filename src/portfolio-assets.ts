import {randomUUID} from 'node:crypto';
import {v2 as cloud,type UploadApiResponse} from 'cloudinary';
import multer from 'multer';
import {PDFDocument} from 'pdf-lib';
import {ensure,HttpError} from './http.js';
import {portfolioAssetJobs,portfolios} from './models.js';
import {cloudStorageConfigured,fetchPayoutPdf,fetchSupportScreenshot,removePayoutPdf,removeSupportScreenshot,uploadPayoutPdf,validateAsset} from './storage.js';
import {portfolioAssetLimits,type AssetKind,type PortfolioAsset,type PortfolioAssets} from './portfolio-policy.js';

export const parsePortfolioUpload=multer({storage:multer.memoryStorage(),limits:{
  fileSize:Math.max(...Object.values(portfolioAssetLimits)),files:1,fields:0,parts:2,
}}).single('file');

function storeImage(file:Express.Multer.File,id:string,kind:'avatar'|'banner'){
  return new Promise<UploadApiResponse>((resolve,reject)=>{
    const fail=()=>reject(new HttpError(502,'The image could not be processed. Try a different image.'));
    const upload=cloud.uploader.upload_stream({
      public_id:id,resource_type:'image',type:'authenticated',overwrite:false,timeout:12000,
      format:'webp',transformation:kind==='avatar'?'c_limit,w_480,h_480,q_80,fl_strip_profile':'c_limit,w_1600,h_640,q_76,fl_strip_profile',
    },(error,result)=>error||!result?fail():resolve(result));
    upload.once('error',fail);
    upload.end(file.buffer);
  });
}
export async function preparePortfolioAsset(file:Express.Multer.File|undefined,kind:AssetKind):Promise<PortfolioAsset>{
  ensure(cloudStorageConfigured,503,'Portfolio storage is not configured.');
  ensure(file,400,'Select a file.');
  ensure(file.size<=portfolioAssetLimits[kind],413,'This file exceeds the size limit for '+kind+'.');
  validateAsset(file,kind==='resume');
  if(kind==='resume'){
    const doc=await PDFDocument.load(file.buffer,{updateMetadata:false,throwOnInvalidObject:true}).catch(()=>null);
    ensure(doc&&doc.getPageCount()>=1&&doc.getPageCount()<=20,415,'Upload an unencrypted PDF with 1 to 20 pages.');
  }
  const id='dinterns/portfolio/'+randomUUID()+(kind==='resume'?'.pdf':'');
  await queuePortfolioAsset(id,kind,new Date(Date.now()+60*60_000));
  if(kind==='resume')await uploadPayoutPdf(id,file.buffer);
  else{
    const result=await storeImage(file,id,kind);
    ensure(result.public_id===id&&result.type==='authenticated'&&result.format==='webp'&&result.bytes<=700*1024,
      422,'The processed image is too large or unsupported. Try a smaller image.');
  }
  return {id,format:kind==='resume'?'pdf':'webp'};
}
export async function queuePortfolioAsset(id:string,kind:AssetKind,deleteAfter=new Date()){
  await portfolioAssetJobs.updateOne({_id:id},{$set:{kind,deleteAfter}},{upsert:true});
}
export async function queuePortfolioAssets(assets?:PortfolioAssets){
  for(const kind of ['avatar','banner','resume'] as const){
    const asset=assets?.[kind];
    if(asset)await queuePortfolioAsset(asset.id,kind);
  }
}
export async function removeAccountPortfolio(owner:unknown){
  const row=await portfolios.findOneAndDelete({userId:owner}).lean();
  if(row)await queuePortfolioAssets(row.assets);
}
export const readPortfolioAsset=(asset:PortfolioAsset,kind:AssetKind)=>
  kind==='resume'?fetchPayoutPdf(asset.id):fetchSupportScreenshot(asset.id,asset.format);

export async function portfolioPrintImage(asset?:PortfolioAsset){
  if(!asset||!cloudStorageConfigured)return;
  try{
    const url=cloud.url(asset.id,{type:'authenticated',resource_type:'image',sign_url:true,
      format:'png',transformation:[{fetch_format:'png'}]});
    const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(5000)});
    if(!response.ok||response.headers.get('content-type')?.split(';')[0]!=='image/png'||
      Number(response.headers.get('content-length'))>5*1024*1024){
      await response.body?.cancel();
      return;
    }
    const bytes=Buffer.from(await response.arrayBuffer());
    return bytes.length<=5*1024*1024?bytes:undefined;
  }catch{return undefined;}
}

export async function cleanPortfolioAssets(now:Date){
  const pending=await portfolioAssetJobs.find({deleteAfter:{$lte:now}}).sort({deleteAfter:1}).limit(20).lean();
  for(const job of pending){
    const kind=job.kind as AssetKind;
    const id=String(job._id);
    if(kind==='resume')await removePayoutPdf(id);
    else await removeSupportScreenshot(id);
    await portfolioAssetJobs.deleteOne({_id:job._id,deleteAfter:job.deleteAfter});
  }
}
