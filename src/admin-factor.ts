import {Router} from 'express';
import {randomBytes,createHash,createCipheriv,createDecipheriv} from 'node:crypto';
import bcrypt from 'bcryptjs';
import {TOTP,Secret} from 'otpauth';
import QRCode from 'qrcode';
import {z} from 'zod';
import {config} from './config.js';
import {adminFactors,users,sessions,transaction} from './models.js';
import {audit,ensure,send} from './http.js';
import {rateLimit} from 'express-rate-limit';
import {limitOptions,perAccount} from './request-limits.js';

const key=createHash('sha256').update('admin-factor-v1:'+(config.ADMIN_FACTOR_KEY||config.JWT_REFRESH_SECRET)).digest();
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
function seal(text:string,id:string){
  const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(Buffer.from(id));
  const data=Buffer.concat([cipher.update(text),cipher.final()]);
  return Buffer.concat([nonce,cipher.getAuthTag(),data]).toString('base64');
}
function open(value:string,id:string){
  const data=Buffer.from(value,'base64'),cipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
  cipher.setAAD(Buffer.from(id));cipher.setAuthTag(data.subarray(12,28));
  return Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString();
}
const otp=(secret:string,label='Admin')=>new TOTP({issuer:'DInterns',label,secret,algorithm:'SHA1',digits:6,period:30});
function step(secret:string,token:string){
  const timestamp=Date.now(),delta=otp(secret).validate({token,window:1,timestamp});
  ensure(delta!==null,401,'Invalid authenticator code. Check your clock and try again.');
  return Math.floor(timestamp/30000)+delta;
}
export async function checkFactor(id:string,token?:string){
  const factor=await adminFactors.findOne({_id:id,enabled:true}).lean();
  if(!factor)return true;
  if(!token)return false;
  if(token.length===32){
    const removed=await adminFactors.deleteOne({_id:id,enabled:true,recovery:digest(token)});
    ensure(removed.deletedCount,401,'Invalid recovery key');
    await sessions.deleteMany({userId:id});
    await audit(id,'admin.factor_recovered',id);
  }else{
    const counter=step(open(factor.secret,id),token);
    const used=await adminFactors.updateOne({_id:id,secret:factor.secret,enabled:true,last:{$lt:counter}},{$set:{last:counter}});
    ensure(used.modifiedCount,401,'Wait for a new authenticator code.');
  }
  return true;
}

export const factorRoutes=Router();
factorRoutes.get('/',async(req,res)=>send(res,{enabled:!!await adminFactors.exists({_id:req.account._id,enabled:true})}));
factorRoutes.post('/',rateLimit({...limitOptions,keyGenerator:perAccount,windowMs:60000,limit:10}),async(req,res)=>{
  const input=z.object({action:z.enum(['setup','enable','disable']),password:z.string().min(1).max(100),code:z.string().max(6).optional()}).strict().parse(req.body);
  const id=String(req.account._id);
  const admin=await users.findById(id).select('+passwordHash');
  ensure(admin&&await bcrypt.compare(input.password,admin.passwordHash),403,'Incorrect password');
  const result=await transaction(async()=>{
    const row=await adminFactors.findById(id).lean();
    if(input.action==='setup'){
      ensure(!row?.enabled,409,'Two-factor authentication is already active');
      const secret=new Secret({size:20}).base32;
      await adminFactors.updateOne({_id:id},{$set:{enabled:false,secret:seal(secret,id),expiresAt:new Date(Date.now()+600000)}},{upsert:true});
      return {secret,qr:await QRCode.toDataURL(otp(secret,admin.email).toString(),{width:260})};
    }
    ensure(row&&input.code,400,'Enter your authenticator code');
    if(input.action==='disable'){
      ensure(row.enabled,409,'Two-factor authentication is not active');
      await checkFactor(id,input.code);
      await adminFactors.deleteOne({_id:id});
      await audit(id,'admin.factor_disabled',id);
      return {enabled:false};
    }
    ensure(!row.enabled&&row.expiresAt>new Date(),409,'Start setup again to get a new QR code');
    const last=step(open(row.secret,id),input.code),recovery=randomBytes(16).toString('hex');
    await adminFactors.updateOne({_id:id},{$set:{enabled:true,last,recovery:digest(recovery)},$unset:{expiresAt:1}});
    await sessions.deleteMany({userId:id,_id:{$ne:req.sessionId}});
    await audit(id,'admin.factor_enabled',id);
    return {enabled:true,recovery};
  });
  send(res,result);
});
