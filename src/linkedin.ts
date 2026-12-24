import {randomBytes} from 'node:crypto';
import {Router} from 'express';
import {rateLimit} from 'express-rate-limit';
import {limitOptions,perAccount} from './request-limits.js';
import {z} from 'zod';
import {config} from './config.js';
import {linkedinStates} from './models.js';
import {ensure,send} from './http.js';

const client=config.LINKEDIN_CLIENT_ID,secret=config.LINKEDIN_CLIENT_SECRET;
export const linkedinEnabled=Boolean(client&&secret);
const redirect=config.FRONTEND_URL+'/linkedin/callback';
export const linkedin=Router();
linkedin.use(rateLimit({...limitOptions,keyGenerator:perAccount,windowMs:60000,limit:12}));
linkedin.post('/start',async(req,res)=>{
  ensure(linkedinEnabled,503,'LinkedIn posting is not configured');
  const {text}=z.object({text:z.string().trim().min(1).max(2900)}).strict().parse(req.body);
  const state=randomBytes(32).toString('hex');
  await linkedinStates.create({_id:state,userId:req.account._id,text,expiresAt:new Date(Date.now()+600000)});
  const query=new URLSearchParams({client_id:client,redirect_uri:redirect,response_type:'code',scope:'openid profile w_member_social',state});
  send(res,{url:'https://www.linkedin.com/oauth/v2/authorization?'+query});
});
linkedin.post('/publish',async(req,res)=>{
  ensure(linkedinEnabled,503,'LinkedIn posting is not configured');
  const {code,state}=z.object({code:z.string().min(1).max(4096),state:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(req.body);
  const draft=await linkedinStates.findOneAndDelete({_id:state,userId:req.account._id,expiresAt:{$gt:new Date()}}).lean();
  ensure(draft,409,'This request expired or was already used. Check your LinkedIn activity before retrying.');
  const token=await fetch('https://www.linkedin.com/oauth/v2/accessToken',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
    body:new URLSearchParams({grant_type:'authorization_code',code,redirect_uri:redirect,client_id:client,client_secret:secret})}).catch(()=>null);
  const access=token?.ok?(await token.json().catch(()=>null))?.access_token:null;
  ensure(access,502,'LinkedIn authorization failed. Reconnect and try again.');
  const headers={Authorization:'Bearer '+access};
  const profile=await fetch('https://api.linkedin.com/v2/userinfo',{headers,redirect:'error',signal:AbortSignal.timeout(10000)}).catch(()=>null);
  const sub=profile?.ok?(await profile.json().catch(()=>null))?.sub:null;
  ensure(sub,502,'Could not identify your LinkedIn account. Check profile permissions.');
  const result=await fetch('https://api.linkedin.com/v2/ugcPosts',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{...headers,'Content-Type':'application/json','X-Restli-Protocol-Version':'2.0.0'},body:JSON.stringify({
      author:'urn:li:person:'+sub,lifecycleState:'PUBLISHED',
      specificContent:{'com.linkedin.ugc.ShareContent':{shareCommentary:{text:draft.text},shareMediaCategory:'NONE'}},
      visibility:{'com.linkedin.ugc.MemberNetworkVisibility':'PUBLIC'},
    })}).catch(()=>null);
  ensure(result?.ok,502,'Could not confirm publication. Check your LinkedIn activity before posting again.');
  send(res,{published:true});
});
