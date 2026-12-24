import {checkFactor} from './admin-factor.js';
import {randomBytes,createHash} from 'node:crypto';
import {Router,type Request,type Response,type NextFunction,type CookieOptions} from 'express';
import {rateLimit} from 'express-rate-limit';
import {accountTraffic,limitOptions,perAccount} from './request-limits.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {z} from 'zod';
import {config,policyVersion,production} from './config.js';
import {users,sessions,policies,usedChallenges,transaction,emailOtps} from './models.js';
import {audit,candidateName,duplicate,email,ensure,equal,hmac,mobile,noStore,password,send,string} from './http.js';

import {attributeReferral,inviteCode} from './coordinators.js';
import {checkEmailOtp,consumeEmailOtp,issueEmailOtp} from './email-otp.js';
import {mailRouteAvailable} from './mail-routing.js';

export type Account = {_id: string; role:'student'|'coordinator'|'admin'|'employee'; employeePages?:string[]; fullName:string; email:string; mobileNumber:string; emailVerified:boolean; mobileVerified:boolean; sessionVersion:number; createdAt:Date; officialTelegramClickedAt?:Date};
declare global {namespace Express {interface Request {account:Account; sessionId:string;}}}
const costs = config.NODE_ENV==='test'?4:12;
const fakeHash = bcrypt.hashSync('internal-timing-placeholder',costs);
const cookie:CookieOptions = {httpOnly:true,secure:production,sameSite:'lax',path:'/api',...(config.COOKIE_DOMAIN?{domain:config.COOKIE_DOMAIN}:{})};
const access = 'di_access', refresh = 'di_refresh';
function token(res:Response,sessionId:string,remember:boolean,kind:'access'|'refresh'){
  const fresh=kind==='refresh';
  const expiresIn=fresh?(remember?config.JWT_REFRESH_EXPIRY:86400):config.JWT_ACCESS_EXPIRY;
  const signed=jwt.sign({remember},fresh?config.JWT_REFRESH_SECRET:config.JWT_SECRET,{algorithm:'HS256',expiresIn,subject:sessionId,audience:kind,issuer:'dinterns'});
  res.cookie(fresh?refresh:access,signed,{...cookie,...(remember?{maxAge:expiresIn*1000}:{})});
}
function readToken(value:unknown, kind:'access'|'refresh'){
  if(typeof value!=='string') return null;
  try {
    const payload=jwt.verify(value,kind==='access'?config.JWT_SECRET:config.JWT_REFRESH_SECRET,{algorithms:['HS256'],issuer:'dinterns',audience:kind});
    if(typeof payload!=='string' && payload.sub && /^[a-f\d]{24}$/.test(payload.sub)) return {sessionId:payload.sub,remember:payload.remember===true};
  } catch { return null; }
  return null;
}
export async function auth(req:Request,res:Response,next:NextFunction){
  const short=readToken(req.cookies[access],'access');
  const credentials=short ?? readToken(req.cookies[refresh],'refresh');
  ensure(credentials,401,'Please sign in to continue');
  const session=await sessions.findOne({_id:credentials.sessionId,expiresAt:{$gt:new Date()}}).lean();
  ensure(session,401,'Your session has expired');
  const user=await users.findOne({_id:session.userId,accountStatus:'active',sessionVersion:session.version}).lean();
  ensure(user,401,'Your session is no longer active');
  req.account=user as unknown as Account;
  req.sessionId=credentials.sessionId;
  if(!short) token(res,credentials.sessionId,credentials.remember,'access');
  noStore(res);
  return accountTraffic(req,res,next);
}
export function role(...accepted:Account['role'][]){
  return (req:Request,_res:Response,next:NextFunction)=>{
    ensure(accepted.includes(req.account.role),403,'You do not have access to this action');
    next();
  };
}
export function accountView(account:Account){
  const {_id,role,fullName,email,mobileNumber,emailVerified,mobileVerified,createdAt,employeePages}=account;
  return {_id,role,fullName,email,mobileNumber,emailVerified,mobileVerified,createdAt,...(role==='employee'?{employeePages}: {})};
}
const challengePrefix = config.NODE_ENV==='test'?'00':'0000';
export const authentication = Router();
const authWindow=15*60_000;
const limited=rateLimit({...limitOptions,windowMs:authWindow,limit:config.NODE_ENV==='test'?200:60});
const passwordLimit=rateLimit({...limitOptions,windowMs:authWindow,limit:12,keyGenerator:perAccount});
const emailLimit=rateLimit({...limitOptions,windowMs:authWindow,limit:req=>req.route.path.endsWith('/otp')?5:12,
  keyGenerator:req=>{
    const address=email.safeParse(req.body?.email);
    return req.route.path+':'+(address.success?hmac(config.JWT_SECRET,address.data):'invalid');
  },
});
const limitLoginTraffic=rateLimit({...limitOptions,limit:120});
const limitLoginAttempts=rateLimit({
  ...limitOptions,windowMs:authWindow,limit:12,skipSuccessfulRequests:true,
  keyGenerator:(_req,res)=>res.locals.loginLimitKey,
});
authentication.get('/challenge',rateLimit({...limitOptions,limit:30}),(_req,res)=>{
  const challenge=Date.now()+'.'+randomBytes(24).toString('hex');
  noStore(res);
  send(res,{challenge,signature:hmac(config.JWT_SECRET,'signup:'+challenge),prefix:challengePrefix});
});
const otp=z.string().trim().regex(/^\d{6}$/,'Enter the six-digit email code');
const signupVerification=z.object({
  email,challenge:z.string().regex(/^\d{13}\.[a-f0-9]{48}$/),signature:z.string().length(64),proof:z.number().int().min(0).max(10_000_000),
}).strict();
authentication.post('/signup/otp',limited,emailLimit,async(req,res)=>{
  const input=signupVerification.parse(req.body);
  const age=Date.now()-Number(input.challenge.split('.')[0]);
  ensure(age>=0&&age<300_000&&equal(input.signature,hmac(config.JWT_SECRET,'signup:'+input.challenge)),400,'Refresh the signup verification and try again');
  ensure(createHash('sha256').update(input.challenge+':'+input.proof).digest('hex').startsWith(challengePrefix),400,'Signup verification failed');
  try{await usedChallenges.create({challenge:input.challenge,expiresAt:new Date(Date.now()+300_000)});}
  catch(error){if(duplicate(error,'challenge'))ensure(false,409,'Refresh the signup verification and try again');throw error;}
  await issueEmailOtp('signup',input.email);
  noStore(res);send(res,{sent:true});
});
const signup=z.object({
  fullName:candidateName,email,mobileNumber:mobile,password,confirmPassword:z.string(),referral:inviteCode.optional(),accepted:z.literal(true),code:otp,
}).strict().refine(data=>data.password===data.confirmPassword,{path:['confirmPassword'],message:'Passwords must match'});
function createSession(user:{_id:unknown;sessionVersion:number},remember:boolean){
  return sessions.create({userId:user._id,version:user.sessionVersion,expiresAt:new Date(Date.now()+(remember?config.JWT_REFRESH_EXPIRY:86400)*1000)});
}
function signIn(res:Response,user:Account,sessionId:unknown,remember:boolean,status=200){
  token(res,String(sessionId),remember,'access');
  token(res,String(sessionId),remember,'refresh');
  noStore(res);send(res,accountView(user),status);
}
authentication.post('/signup',limited,emailLimit,async(req,res)=>{
  const input=signup.parse(req.body);
  const verification=await checkEmailOtp('signup',input.email,input.code);
  const hash=await bcrypt.hash(input.password,costs);
  try{
    const {user,session}=await transaction(async()=>{
      await consumeEmailOtp(verification);
      const user=await users.create({fullName:input.fullName,email:input.email,emailVerified:true,mobileNumber:input.mobileNumber,passwordHash:hash,role:'student'});
      await attributeReferral(input.referral,user._id);
      await policies.create({userId:user._id,acceptedAt:new Date(),termsVersion:policyVersion,privacyVersion:policyVersion});
      return {user,session:await createSession({_id:user._id,sessionVersion:user.sessionVersion},false)};
    });
    signIn(res,user as unknown as Account,session._id,false,201);
  }catch(error){if(duplicate(error))ensure(false,409,'An account already uses this email or mobile number');throw error;}
});
function loginFilter(identifier:string){
  return identifier.includes('@')?{email:email.parse(identifier)}:{mobileNumber:mobile.parse(identifier)};
}
const loginInput=z.object({factor:z.string().trim().regex(/^(?:[0-9]{6}|[a-f0-9]{32})$/).optional(),identifier:string(3,254),password:z.string().min(1).max(100),remember:z.boolean().default(false)}).strict();
const findLoginUser=(filter:ReturnType<typeof loginFilter>)=>users.findOne(filter).select('+passwordHash').exec();
type LoginAttempt={input:z.infer<typeof loginInput>;user:Awaited<ReturnType<typeof findLoginUser>>};
authentication.post('/login',limitLoginTraffic,async(req,res,next)=>{
  const input=loginInput.parse(req.body);
  const filter=loginFilter(input.identifier);
  const user=await findLoginUser(filter);
  // Email and mobile share a limit for the same account.
  const identity=user?`account:${user._id}`:`identifier:${filter.email??filter.mobileNumber}`;
  res.locals.loginLimitKey=hmac(config.JWT_SECRET,'login:'+identity);
  res.locals.loginAttempt={input,user} satisfies LoginAttempt;
  next();
},limitLoginAttempts,async(_req,res)=>{
  const {input,user}=res.locals.loginAttempt as LoginAttempt;
  const match=await bcrypt.compare(input.password,user?.passwordHash||fakeHash);
  ensure(match&&user&&user.accountStatus==='active',401,'Invalid credentials or unavailable account');
  const session=await transaction(async()=>{
    if(user.role==='admin'&&!await checkFactor(String(user._id),input.factor))return null;
    const entry=await createSession({_id:user._id,sessionVersion:user.sessionVersion},input.remember);
    if(user.role==='admin') await audit(user._id,'admin.login',user._id);
    return entry;
  });
  if(!session)return send(res,{factorRequired:true});
  signIn(res,user as unknown as Account,session._id,input.remember);
});
authentication.get('/me',auth,(req,res)=>send(res,accountView(req.account)));
authentication.post('/logout',async(req,res)=>{
  const session=readToken(req.cookies[access],'access')??readToken(req.cookies[refresh],'refresh');
  if(session) await sessions.deleteOne({_id:session.sessionId});
  res.clearCookie(access,cookie).clearCookie(refresh,cookie);
  send(res,{signedOut:true});
});
authentication.post('/change-password',auth,passwordLimit,async(req,res)=>{
  const input=z.object({currentPassword:z.string().min(1).max(100),password}).strict().parse(req.body);
  const user=await users.findById(req.account._id).select('+passwordHash');
  ensure(user&&await bcrypt.compare(input.currentPassword,user.passwordHash),403,'Current password is incorrect');
  const hash=await bcrypt.hash(input.password,costs);
  await transaction(async()=>{
    const result=await users.updateOne({_id:user._id,passwordHash:user.passwordHash},{$set:{passwordHash:hash},$inc:{sessionVersion:1}});
    ensure(result.modifiedCount,409,'Password has already changed');
    await sessions.deleteMany({userId:user._id});
  });
  res.clearCookie(access,cookie).clearCookie(refresh,cookie);
  send(res,{signedOut:true});
});
const resetBinding=(user:{_id:unknown;sessionVersion:number})=>String(user._id)+':'+user.sessionVersion;
authentication.post('/password-reset/otp',limited,emailLimit,async(req,res)=>{
  const input=z.object({email}).strict().parse(req.body);
  ensure(await mailRouteAvailable('passwordReset'),503,'Password reset email is temporarily unavailable');
  const user=await users.findOne({email:input.email,accountStatus:'active'}).select('_id sessionVersion').lean();
  noStore(res);send(res,{accepted:true});
  if(user)void issueEmailOtp('reset',input.email,resetBinding({_id:user._id,sessionVersion:user.sessionVersion})).catch(()=>console.warn('Password reset email could not be prepared'));
});
authentication.post('/password-reset',limited,emailLimit,async(req,res)=>{
  const input=z.object({email,code:otp,password}).strict().parse(req.body);
  const user=await users.findOne({email:input.email,accountStatus:'active'}).select('_id sessionVersion').lean();
  const verification=await checkEmailOtp('reset',input.email,input.code,user?resetBinding({_id:user._id,sessionVersion:user.sessionVersion}):'unknown');
  ensure(user,400,'Invalid or expired email code. Request a new code and try again.');
  await finishReset(res,{_id:user._id,sessionVersion:user.sessionVersion},input,verification);
});

// Exchange the email code for a short-lived, single-use grant tied to this login.
const profileBinding=(req:Request)=>resetBinding(req.account)+':'+req.sessionId;
const grantDigest=(req:Request,token:string)=>hmac(config.JWT_REFRESH_SECRET,'profile-reset:'+profileBinding(req)+':'+token);
authentication.post('/change-password/otp',auth,passwordLimit,async(req,res)=>{
  noStore(res);
  z.object({}).strict().parse(req.body??{});
  await issueEmailOtp('profile-reset',req.account.email,profileBinding(req));
  send(res,{accepted:true});
});
authentication.post('/change-password/verify',auth,passwordLimit,async(req,res)=>{
  noStore(res);
  const {code}=z.object({code:otp}).strict().parse(req.body);
  const row=await checkEmailOtp('profile-reset',req.account.email,code,profileBinding(req));
  const token=randomBytes(32).toString('hex');
  const grant=await emailOtps.updateOne({...row,usedAt:{$exists:false},expiresAt:{$gt:new Date()}},
    {$set:{digest:grantDigest(req,token),binding:'verified',expiresAt:new Date(Date.now()+300000)}});
  ensure(grant.modifiedCount,400,'Code already used or expired. Request a new code.');
  send(res,{token});
});
authentication.post('/change-password/reset',auth,passwordLimit,async(req,res)=>{
  noStore(res);
  const {token,password:next}=z.object({token:z.string().regex(/^[a-f0-9]{64}$/),password}).strict().parse(req.body);
  const digest=grantDigest(req,token);
  const grant=await emailOtps.findOne({email:req.account.email,purpose:'profile-reset',digest,binding:'verified',
    expiresAt:{$gt:new Date()},usedAt:{$exists:false}}).select('_id').lean();
  ensure(grant,400,'Verification expired. Please request a new code.');
  await finishReset(res,req.account,{email:req.account.email,password:next},{_id:grant._id,digest});
});

async function finishReset(res:Response,user:{_id:unknown;sessionVersion:number},input:{email:string;password:string},verification:{_id:unknown;digest:string}){
  const hash=await bcrypt.hash(input.password,costs);
  await transaction(async()=>{
    await consumeEmailOtp(verification);
    const changed=await users.updateOne({_id:user._id,email:input.email,accountStatus:'active',sessionVersion:user.sessionVersion},{$set:{passwordHash:hash,emailVerified:true},$inc:{sessionVersion:1}});
    ensure(changed.modifiedCount,409,'Your account changed. Request a new code and try again');
    await sessions.deleteMany({userId:user._id});
    await audit(user._id,'account.password_reset',user._id);
  });
  res.clearCookie(access,cookie).clearCookie(refresh,cookie);
  noStore(res);send(res,{reset:true});
}
