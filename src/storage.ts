import {randomUUID} from 'node:crypto';
import {v2 as cloud,type UploadApiResponse} from 'cloudinary';
import multer from 'multer';
import {config} from './config.js';
import {ensure,HttpError} from './http.js';

const MiB=1024*1024;
const pdfLimit=10*MiB;
const imageLimit=5*MiB;
const imageTypes=['image/png','image/jpeg','image/webp'];

cloud.config({
  cloud_name:config.CLOUDINARY_CLOUD_NAME,api_key:config.CLOUDINARY_API_KEY,
  api_secret:config.CLOUDINARY_API_SECRET,secure:true,
});

export const uploads=multer({
  storage:multer.memoryStorage(),
  limits:{fileSize:pdfLimit,files:2,fields:12,fieldSize:6000,parts:14},
  fileFilter:(_req,file,callback)=>{
    if(file.fieldname==='tasks'&&(file.mimetype!=='application/pdf'||!/\.pdf$/i.test(file.originalname))){
      callback(new HttpError(415,'The task document must be a .pdf file.'));
      return;
    }
    if(file.fieldname==='image'&&!imageTypes.includes(file.mimetype)){
      callback(new HttpError(415,'The domain image must be a PNG, JPEG or WebP file.'));
      return;
    }
    callback(null,true);
  },
}).fields([{name:'image',maxCount:1},{name:'tasks',maxCount:1}]);

function hasPdfSignature(bytes:Buffer){
  if(!/^%PDF-[12]\.\d[\r\n]/.test(bytes.subarray(0,16).toString('ascii')))return false;
  const trailer=bytes.subarray(-2048).toString('ascii').match(/startxref\s+(\d+)\s+%%EOF[\x00\t\n\f\r ]*$/);
  const offset=Number(trailer?.[1]);
  if(!Number.isSafeInteger(offset)||offset<9||offset>=bytes.length)return false;
  return /^(?:xref\s|\d+\s+\d+\s+obj\b)/.test(bytes.subarray(offset,offset+48).toString('ascii'));
}
export function validateAsset(file:Express.Multer.File,pdf:boolean){
  const bytes=file.buffer;
  if(pdf){
    ensure(bytes.length<=pdfLimit,413,'Task PDFs must be 10 MB or smaller.');
    ensure(file.mimetype==='application/pdf'&&/\.pdf$/i.test(file.originalname)&&hasPdfSignature(bytes),415,'This file is not a valid PDF. Export it as a PDF and try again.');
    return;
  }
  ensure(bytes.length<=imageLimit,413,'Domain images must be 5 MB or smaller.');
  const png=file.mimetype==='image/png'&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const jpeg=file.mimetype==='image/jpeg'&&bytes.subarray(0,3).equals(Buffer.from([255,216,255]));
  const webp=file.mimetype==='image/webp'&&bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP';
  ensure(png||jpeg||webp,415,'Upload a valid PNG, JPEG or WebP image.');
}
export const cloudStorageConfigured=Boolean(config.CLOUDINARY_CLOUD_NAME&&config.CLOUDINARY_API_KEY&&config.CLOUDINARY_API_SECRET);
function configured(){ensure(cloudStorageConfigured,503,'Cloudinary is not configured on the backend.');}
function uploadError(error:unknown,pdf:boolean){
  const status=(error as {http_code?:number})?.http_code;
  if(status===401||status===403)return new HttpError(502,'Cloudinary rejected the upload. Check the backend API credentials and permissions.');
  if(status===408||status===420||status===429)return new HttpError(503,'Cloudinary is busy or timed out. Please try again.');
  if(status===413)return new HttpError(413,pdf?'Cloudinary rejected the size of this PDF. Try a smaller file.':'Cloudinary rejected the size of this image. Try a smaller file.');
  return new HttpError(502,pdf?'The PDF could not be uploaded to Cloudinary. Please try again.':'The image could not be uploaded to Cloudinary. Please try again.');
}
async function uploadAsset(bytes:Buffer,id:string,pdf:boolean,privateImage=false){
  configured();
  return await new Promise<UploadApiResponse>((resolve,reject)=>{
    const upload=cloud.uploader.upload_stream({
      public_id:id,
      resource_type:pdf?'raw':'image',type:pdf||privateImage?'authenticated':'upload',
      overwrite:false,timeout:12000,
    },(error,result)=>{
      if(error||!result){reject(uploadError(error,pdf));return;}
      resolve(result);
    });
    upload.once('error',error=>reject(uploadError(error,pdf)));
    upload.end(bytes);
  });
}
export async function storeAsset(file:Express.Multer.File,pdf:boolean,folder:'domains'|'updates'='domains'){
  validateAsset(file,pdf);
  const result=await uploadAsset(file.buffer,'dinterns/'+(pdf?'tasks/':folder+'/')+randomUUID()+(pdf?'.pdf':''),pdf);
  return {id:result.public_id,url:pdf?'':cloud.url(result.public_id,{
    version:result.version,transformation:[{width:768,crop:'limit',quality:'auto',fetch_format:'auto'}],
  })};
}
export async function uploadPayoutPdf(id:string,bytes:Buffer){
  ensure(bytes.length<=pdfLimit&&hasPdfSignature(bytes),500,'The payout PDF could not be generated');
  const result=await uploadAsset(bytes,id,true);
  ensure(result.public_id===id&&result.resource_type==='raw'&&result.type==='authenticated',502,'Cloudinary did not confirm private payout storage');
}
export async function removePayoutPdf(id:string){
  configured();
  const options={resource_type:'raw',type:'authenticated',invalidate:true,timeout:12000} as const;
  const result=await cloud.uploader.destroy(id,options).catch(()=>null);
  ensure(result?.result==='ok'||result?.result==='not found',502,'Cloudinary could not confirm deletion. Retry from Payment History.');
}
export async function removeUpdateImage(id:string){
  const options={resource_type:'image',type:'upload',invalidate:true,timeout:5000} as const;
  const result=await cloud.uploader.destroy(id,options);
  ensure(result?.result==='ok'||result?.result==='not found',502,'Announcement image removal was not confirmed.');
}
export async function removeAsset(id:string,pdf:boolean){
  const options={resource_type:pdf?'raw':'image',type:pdf?'authenticated':'upload',timeout:5000} as const;
  await cloud.uploader.destroy(id,options);
}
async function fetchPrivatePdf(id:string,label:string){
  configured();
  const url=cloud.utils.private_download_url(id,'',{resource_type:'raw',type:'authenticated',expires_at:Math.floor(Date.now()/1000)+90});
  const bytes=await (async()=>{
    try{
      const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(12000)});
      if(!response.ok||Number(response.headers.get('content-length')??0)>pdfLimit){
        await response.body?.cancel();
        throw new HttpError(502,label+' is unavailable. Contact support if the problem continues.');
      }
      return Buffer.from(await response.arrayBuffer());
    }catch(error){
      if(error instanceof HttpError)throw error;
      throw new HttpError(503,'Cloudinary did not respond. Please try downloading the PDF again.');
    }
  })();
  ensure(bytes.length<=pdfLimit&&hasPdfSignature(bytes),502,label+' is invalid. Contact support.');
  return bytes;
}
export const fetchTask=(id:string)=>fetchPrivatePdf(id,'The task PDF');
export const fetchPayoutPdf=(id:string)=>fetchPrivatePdf(id,'The payout PDF');

export async function uploadSupportScreenshot(file:Express.Multer.File,id:string){
  const result=await uploadAsset(file.buffer,id,false,true);
  ensure(result.public_id===id&&result.resource_type==='image'&&result.type==='authenticated'&&
    ['png','jpg','webp'].includes(result.format),502,'Cloudinary did not confirm private screenshot storage.');
  return result.format;
}
export async function removeSupportScreenshot(id:string){
  configured();
  const options={resource_type:'image',type:'authenticated',invalidate:true,timeout:12000} as const;
  const result=await cloud.uploader.destroy(id,options).catch(()=>null);
  ensure(result?.result==='ok'||result?.result==='not found',502,'Cloudinary could not delete this screenshot. Please try again.');
}
export async function fetchSupportScreenshot(id:string,format:string){
  configured();
  const url=cloud.utils.private_download_url(id,format,{
    resource_type:'image',type:'authenticated',expires_at:Math.floor(Date.now()/1000)+90,
  });
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(12000)}).catch(()=>null);
  if(!response?.ok||Number(response.headers.get('content-length')??0)>imageLimit){
    await response?.body?.cancel().catch(()=>{});
    throw new HttpError(502,'The screenshot could not be loaded. Please try again.');
  }
  const bytes=await response.arrayBuffer().catch(()=>null);
  ensure(bytes&&bytes.byteLength<=imageLimit,502,'The screenshot could not be loaded.');
  return Buffer.from(bytes);
}
