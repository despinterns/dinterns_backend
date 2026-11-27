import {createHmac,timingSafeEqual} from 'node:crypto';
import type {Request,Response} from 'express';
import {z} from 'zod';
import {audits, notifications, settings} from './models.js';

export class HttpError extends Error {
  constructor(public status:number,message:string){super(message);}
}
export function ensure(ok:unknown,status:number,message:string): asserts ok {
  if (!ok) throw new HttpError(status,message);
}
export const oid = z.string().regex(/^[a-f0-9]{24}$/i,'Invalid record ID');
export const enrollmentCode = z.string().trim().toUpperCase().regex(/^DI\/[A-Z0-9]{2,8}\/\d{6}$/,'Enter a valid certificate ID');
export const string = (min:number,max:number) => z.string().trim().min(min).max(max);
export const candidateName = string(2,100).regex(/^[\p{L}\p{M} .’'\-]+$/u,'Use letters, spaces, apostrophes, periods or hyphens');
export const email = z.email().trim().toLowerCase().max(254);
export const mobile = z.string().trim().transform(input => input.replace(/[\s()-]/g,'').replace(/^0(?=\d{10}$)/,'').replace(/^(?:\+91|91)(?=\d{10}$)/,'')).pipe(z.string().regex(/^[6-9]\d{9}$/,'Enter a valid Indian mobile number')).transform(value=>'+91'+value);
export const password = z.string().min(12).max(72).refine(value=>Buffer.byteLength(value)<=72 && /[A-Z]/.test(value) && /[a-z]/.test(value) && /\d/.test(value) && /[^a-zA-Z0-9]/.test(value),'Use at least 12 characters with uppercase, lowercase, a number and a symbol');
export const date = z.iso.date().transform(value=>new Date(value+'T00:00:00Z'));
export function key(req:Request,name='id'){return oid.parse(req.params[name]);}
export function send(res:Response,data:unknown,status=200){return res.status(status).json({data});}
export function duplicate(error:unknown, field?:string){
  const failure=error as {code?:number;keyPattern?:Record<string,number>};
  return failure?.code===11000 && (!field || Boolean(failure.keyPattern?.[field]));
}
export function hmac(secret:string,payload:string|Buffer){return createHmac('sha256',secret).update(payload).digest('hex');}
export function equal(a:string,b:string){
  const x=Buffer.from(a), y=Buffer.from(b);
  return x.length===y.length && timingSafeEqual(x,y);
}
export const escaped = (query:string) => query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
export const pagination = z.object({
  page:z.coerce.number().int().min(1).max(10000).default(1), q:string(0,100).default(''),
  status:string(0,40).default(''),domain:oid.optional(),from:date.optional(),to:date.optional(),
  sort:z.enum(['newest','oldest']).default('newest'),category:string(0,80).optional(),
});
export function notify(userId:unknown,title:string,body:string,href:string){
  return notifications.create({userId,title,body,href});
}
export function audit(actorId:unknown,action:string,targetId:unknown,metadata:Record<string,unknown>={}){
  return audits.create({actorId,action,targetId:String(targetId),metadata});
}
export async function signatory(){
  return (await settings.findOne({key:'main'}).lean())?.signatory || 'Internship Programme Coordinator';
}
export function noStore(res:Response){
  res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
}
