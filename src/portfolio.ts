import {randomBytes} from 'node:crypto';
import mongoose from 'mongoose';
import {Router,type Request,type Response} from 'express';
import {rateLimit} from 'express-rate-limit';
import {limitOptions,perAccount} from './request-limits.js';
import {z} from 'zod';
import {config} from './config.js';
import type {Account} from './auth.js';
import {ensure,duplicate,noStore,notify,send} from './http.js';
import {portfolioAssetJobs,portfolioPayments,portfolios,transaction,users} from './models.js';
import {portfolioPaymentView} from './portfolio-billing.js';
import {approvedProjects,credentialQuery,portfolioCredentials,portfolioExportCredentials,qualifyingInternship} from './portfolio-credentials.js';
import {portfolioPdf} from './portfolio-pdf.js';
import {cleanPortfolioAssets,parsePortfolioUpload,portfolioPrintImage,preparePortfolioAsset,queuePortfolioAsset,queuePortfolioAssets,readPortfolioAsset} from './portfolio-assets.js';
import {
  assetKind,credentialOverrideCap,dayMs,enforcePortfolioCap,freeDeadline,newPortfolio,portfolioAssetLimits,portfolioContent,
  portfolioPaidProduct,portfolioPlans,portfolioSiteVisible,portfolioState,portfolioViolations,purgeDeadline,yearsAfter,
  type AssetKind,type PortfolioAssets,type PortfolioAsset,type PortfolioContent,type PortfolioTerm,
} from './portfolio-policy.js';

type Row=PortfolioTerm&{
  _id:mongoose.Types.ObjectId;userId:mongoose.Types.ObjectId;slug:string;content:PortfolioContent;
  assets:PortfolioAssets;revision:number;published:boolean;lastOwnerAt:Date;freeNotifiedFor?:Date;
};
const ownerRouter=Router(),publicRouter=Router();
export {ownerRouter as ownerPortfolio,publicRouter as publicPortfolio};
export const portfolioEnabled=config.PORTFOLIO_ENABLED;
const revision=z.object({revision:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER)}).strict();
const slugSchema=z.string().regex(/^[a-z0-9]{24}$/);
for(const router of [ownerRouter,publicRouter]){
  router.use((_req,res,next)=>{
    noStore(res);
    res.set('X-Robots-Tag','noindex, nofollow');
    next();
  });
}
ownerRouter.use(async(_req,_res,next)=>{
  ensure(await portfolioSiteVisible(),404,'Portfolio is unavailable');
  next();
});

let warnedAt=0;
export async function portfolioCapacity(){
  if(!config.PORTFOLIO_DB_BUDGET_BYTES)return {available:true,budgetBytes:0};
  const database=mongoose.connection.db;
  ensure(database,503,'Database storage is unavailable.');
  const stats=await database.command({dbStats:1,scale:1}).catch(()=>null);
  ensure(stats&&Number.isFinite(stats.dataSize)&&Number.isFinite(stats.indexSize),503,'Portfolio storage capacity could not be checked.');
  const budgetBytes=config.PORTFOLIO_DB_BUDGET_BYTES;
  const usageBytes=stats.dataSize+stats.indexSize;
  if(usageBytes>=budgetBytes*0.85&&Date.now()-warnedAt>=dayMs){
    warnedAt=Date.now();
    console.warn('Portfolio database capacity alert',JSON.stringify({usageBytes,budgetBytes}));
  }
  return {available:usageBytes<budgetBytes*0.9,usageBytes,budgetBytes};
}

const own=(req:Request)=>({userId:req.account._id});
const requireRow=async(req:Request)=>{
  const row=await portfolios.findOne(own(req)).lean<Row>();
  ensure(row,404,'Activate your portfolio first.');
  return row;
};
function ensureActive(row:Row,account:Account){
  const state=effectiveState(row,account.role==='coordinator');
  ensure(state.status==='active',409,'Restore or reapply for this portfolio before editing.');
  return state.tier;
}
async function changed(row:Row,expected:number,values:Record<string,unknown>,unset:Record<string,1>={}){
  ensure(row.revision===expected,409,'This portfolio changed in another session. Reload and try again.');
  enforcePortfolioCap({...row,...values});
  const result=await portfolios.findOneAndUpdate({_id:row._id,revision:expected},{$set:values,$inc:{revision:1},$unset:unset},{new:true}).lean<Row>();
  ensure(result,409,'This portfolio changed in another session. Reload and try again.');
  return result;
}
async function ownerView(row:Row|null,account:Account){
  const owner=account._id;
  const coordinatorBenefit=account.role==='coordinator';
  const [eligible,latestPayment]=await Promise.all([
    qualifyingInternship(owner),
    row&&!coordinatorBenefit?portfolioPayments.findOne({portfolioId:row._id,userId:owner,testMode:config.PAYU_ENV==='test'})
      .sort({createdAt:-1,_id:-1}).lean():null,
  ]);
  const state=row&&await availableState(row,coordinatorBenefit);
  const allowedReapplication=Boolean(row?.internshipClaim&&row.internshipClaim.until<=new Date()&&
    config.PORTFOLIO_INTERNSHIP_REAPPLICATION==='new-completion');
  const canClaim=Boolean(!coordinatorBenefit&&eligible&&(!row?.internshipClaim||
    (allowedReapplication&&await qualifyingInternship(owner,{
      excluded:row.internshipClaim?.certificateId,completedAfter:row.internshipClaim?.claimedAt,
    }))));
  return {
    profile:row&&{slug:row.slug,revision:row.revision,published:row.published,content:row.content,
      assets:{resume:Boolean(row.assets?.resume),avatar:Boolean(row.assets?.avatar),banner:Boolean(row.assets?.banner)},
      state,violations:portfolioViolations(row.content,state!.tier)},
    limits:portfolioPlans,paid:portfolioPaidProduct,mediaEligible:Boolean(eligible),canClaim,coordinatorBenefit,
    payment:latestPayment?portfolioPaymentView(latestPayment):undefined,
    credentialOverrideCap,fileLimits:portfolioAssetLimits,
  };
}
function effectiveState(row:Row,coordinator:boolean){
  return coordinator?{tier:'paid',status:'active',deadline:undefined} as const:portfolioState(row,new Date());
}
async function availableState(row:Row,coordinator=false){
  const state=effectiveState(row,coordinator);
  if(state.tier==='internship'&&state.status==='active'&&
    !await qualifyingInternship(row.userId,{required:row.internshipClaim?.certificateId}))return {...state,status:'expired' as const};
  return state;
}
ownerRouter.get('/',async(req,res)=>{
  const now=new Date(),startOfUtcDay=new Date(now.toISOString().slice(0,10)+'T00:00:00Z');
  const touched=req.account.role==='coordinator'?null:await portfolios.findOneAndUpdate({...own(req),tier:'free',freeDeadline:{$gt:now},lastOwnerAt:{$lt:startOfUtcDay}},
    {$set:{lastOwnerAt:now,freeDeadline:freeDeadline(now)},$unset:{freeNotifiedFor:1}},{new:true}).lean<Row>();
  send(res,await ownerView(touched??await portfolios.findOne(own(req)).lean<Row>(),req.account));
});
ownerRouter.post('/activate',async(req,res)=>{
  const existing=await portfolios.findOne(own(req)).lean<Row>();
  if(existing)return send(res,await ownerView(existing,req.account));
  ensure((await portfolioCapacity()).available,503,'New portfolio activations are temporarily paused due to storage capacity.');
  const now=new Date();
  // Account names are private by default. An owner explicitly enters their display name.
  try{
    const row=await portfolios.create({...own(req),slug:randomBytes(12).toString('hex'),content:newPortfolio(),
      assets:{},revision:0,tier:'free',published:false,lastOwnerAt:now,freeDeadline:freeDeadline(now)});
    send(res,await ownerView(row.toObject() as unknown as Row,req.account),201);
  }catch(error){
    if(!duplicate(error,'userId'))throw error;
    send(res,await ownerView(await requireRow(req),req.account));
  }
});
ownerRouter.patch('/',async(req,res)=>{
  const {revision:expected,content}=revision.extend({content:portfolioContent}).parse(req.body);
  const row=await requireRow(req);
  const issues=portfolioViolations(content,ensureActive(row,req.account));
  ensure(!issues.length,400,issues.join(' '));
  ensure(!content.showResume||row.assets?.resume,400,'Upload a resume before showing it.');
  send(res,await ownerView(await changed(row,expected,{content}),req.account));
});
ownerRouter.post('/visibility',async(req,res)=>{
  const {revision:expected,published}=revision.extend({published:z.boolean()}).parse(req.body);
  const row=await requireRow(req);
  if(published){
    const tier=ensureActive(row,req.account);
    ensure((await availableState(row,req.account.role==='coordinator')).status==='active',409,'This portfolio plan is no longer eligible.');
    portfolioContent.parse(row.content);
    const issues=portfolioViolations(row.content,tier);
    ensure(!issues.length,409,issues.join(' '));
  }
  send(res,await ownerView(await changed(row,expected,{published}),req.account));
});
ownerRouter.post('/restore',async(req,res)=>{
  const {revision:expected}=revision.parse(req.body);
  const row=await requireRow(req),now=new Date();
  ensure(effectiveState(row,req.account.role==='coordinator').status==='inactive',409,'The 72-hour restoration window is closed.');
  send(res,await ownerView(await changed(row,expected,{lastOwnerAt:now,freeDeadline:freeDeadline(now)},{freeNotifiedFor:1}),req.account));
});
ownerRouter.post('/claim-internship',async(req,res)=>{
  ensure(req.account.role!=='coordinator',409,'Your coordinator benefit already includes the No Restriction plan.');
  const {revision:expected}=revision.parse(req.body);
  const row=await requireRow(req),now=new Date();
  const renew=Boolean(row.internshipClaim);
  if(renew)ensure(config.PORTFOLIO_INTERNSHIP_REAPPLICATION==='new-completion'&&row.internshipClaim!.until<=now,
    409,'Internship portfolio reapplication is currently unavailable.');
  ensure(row.tier!=='free'||portfolioState(row,now).status!=='expired',409,'The Free portfolio restoration window is closed.');
  const certificateId=await qualifyingInternship(row.userId,{
    excluded:row.internshipClaim?.certificateId,completedAfter:row.internshipClaim?.claimedAt,
  });
  ensure(certificateId,403,'A verified completed DInterns internship is required.');
  const active=portfolioState(row,now).status==='active';
  const tier=row.paidUntil&&row.paidUntil>now?'paid':'internship';
  send(res,await ownerView(await changed(row,expected,{tier,internshipClaim:{certificateId,claimedAt:now,until:yearsAfter(now,1)},
    published:active&&row.published},{freeDeadline:1,freeNotifiedFor:1}),req.account));
});
ownerRouter.post('/switch-to-free',async(req,res)=>{
  const {revision:expected}=revision.parse(req.body);
  const row=await requireRow(req),now=new Date();
  ensure(row.tier!=='free'&&(await availableState(row,req.account.role==='coordinator')).status==='expired',409,'Switching to Free is available after the current plan expires.');
  send(res,await ownerView(await changed(row,expected,{tier:'free',published:false,lastOwnerAt:now,freeDeadline:freeDeadline(now)},{freeNotifiedFor:1}),req.account));
});
ownerRouter.get('/credentials',async(req,res)=>{
  const row=await requireRow(req);
  const {page,type}=credentialQuery.parse(req.query);
  send(res,await portfolioCredentials(row.userId,page,type));
});
ownerRouter.post('/credentials/preview',async(req,res)=>{
  const row=await requireRow(req);
  const {page,type}=credentialQuery.parse(req.query);
  const selection=portfolioContent.shape.credentials.parse(req.body);
  send(res,await portfolioCredentials(row.userId,page,type,selection));
});
ownerRouter.get('/approved-projects',async(req,res)=>{
  const row=await requireRow(req);
  send(res,await approvedProjects(row.userId));
});

const assetLimiter=rateLimit({...limitOptions,keyGenerator:perAccount,windowMs:60000,limit:8});
ownerRouter.post('/assets/:kind',assetLimiter,async(req,res,next)=>{
  const kind=assetKind.parse(req.params.kind);
  const {revision:expected}=revision.parse(req.query);
  const row=await requireRow(req);
  ensureActive(row,req.account);
  ensure(expected===row.revision,409,'This portfolio has changed. Reload before uploading.');
  if(kind!=='resume')ensure(await qualifyingInternship(row.userId),403,'Complete a verified DInterns internship to upload an avatar or banner.');
  ensure((await portfolioCapacity()).available,503,'New portfolio uploads are temporarily paused due to storage capacity.');
  res.locals.uploadPortfolio={kind,expected,row};
  next();
},parsePortfolioUpload,async(req,res)=>{
  const {kind,expected,row}=res.locals.uploadPortfolio as {kind:AssetKind;expected:number;row:Row};
  const asset=await preparePortfolioAsset(req.file,kind);
  const updated=await transaction(async()=>{
    ensureActive(row,req.account);
    if(kind!=='resume')ensure(await qualifyingInternship(row.userId),403,'A verified completed internship is required.');
    const reservation=await portfolioAssetJobs.deleteOne({_id:asset.id,deleteAfter:{$gt:new Date()}});
    ensure(reservation.deletedCount,409,'Upload expired. Try again.');
    const previous=row.assets?.[kind];
    const content=kind==='resume'?{...row.content,showResume:false}:row.content;
    const profile=await changed(row,expected,{assets:{...row.assets,[kind]:asset},content});
    if(previous)await queuePortfolioAsset(previous.id,kind);
    return profile;
  });
  send(res,await ownerView(updated,req.account));
});
ownerRouter.delete('/assets/:kind',async(req,res)=>{
  const kind=assetKind.parse(req.params.kind);
  const {revision:expected}=revision.parse(req.query);
  const row=await requireRow(req);
  const updated=await transaction(async()=>{
    const assets={...row.assets};
    if(assets[kind])await queuePortfolioAsset(assets[kind]!.id,kind);
    delete assets[kind];
    return changed(row,expected,{assets,content:kind==='resume'?{...row.content,showResume:false}:row.content});
  });
  send(res,await ownerView(updated,req.account));
});

async function guestRow(req:Request){
  const parsed=slugSchema.safeParse(req.params.slug);
  ensure(parsed.success,404,'Portfolio not found.');
  ensure(await portfolioSiteVisible(),404,'Portfolio not found.');
  const row=await portfolios.findOne({slug:parsed.data,published:true}).lean<Row>();
  ensure(row,404,'Portfolio not found.');
  const account=await users.findOne({_id:row.userId,accountStatus:'active',role:{$in:['student','coordinator']}}).select('role').lean();
  ensure(account&&(await availableState(row,account.role==='coordinator')).status==='active',404,'Portfolio not found.');
  return row;
}
const mediaPath=(slug:string,kind:AssetKind)=>'/portfolios/'+slug+'/assets/'+kind;
export function publicPortfolioFields(row:Pick<Row,'content'|'assets'|'slug'>,mediaEligible:boolean){
  const c=row.content,s=c.sections,assets=row.assets??{};
  const skills=s.skills?c.skills.filter(item=>item.visible).map(item=>item.label):[];
  const projects=s.projects?c.projects.filter(item=>item.visible).map(({title,description,stack,repo,demo})=>({title,description,stack,repo,demo})):[];
  const contacts=s.contacts?c.contacts.filter(item=>item.visible).map(({type,label,value})=>({type,label,value})):[];
  const profiles=s.profiles?c.profiles.filter(item=>item.visible).map(({label,url})=>({label,url})):[];
  return {
    name:c.name,headline:c.headline,location:c.location,intro:c.intro,
    ...(mediaEligible&&assets.avatar?{avatar:mediaPath(row.slug,'avatar')}:{}),
    ...(mediaEligible&&assets.banner?{banner:mediaPath(row.slug,'banner')}:{}),
    ...(c.showResume&&assets.resume?{resume:mediaPath(row.slug,'resume')}:{}),
    ...(s.about&&c.about?{about:c.about}:{}),
    ...(skills.length?{skills}:{}),...(projects.length?{projects}:{}),...(contacts.length?{contacts}:{}),...(profiles.length?{profiles}:{}),
  };
}
publicRouter.get('/:slug',async(req,res)=>{
  const row=await guestRow(req);
  const [mediaEligible,credentials]=await Promise.all([
    row.assets?.avatar||row.assets?.banner?qualifyingInternship(row.userId):Promise.resolve(undefined),
    row.content.sections.credentials?portfolioCredentials(row.userId,1,undefined,row.content.credentials):Promise.resolve(null),
  ]);
  await ensureGuestRevision(req,row);
  send(res,{...publicPortfolioFields(row,Boolean(mediaEligible)),...(credentials?.items.length?{credentials}: {})});
});
publicRouter.get('/:slug/credentials',async(req,res)=>{
  const row=await guestRow(req);
  const {page,type}=credentialQuery.parse(req.query);
  const credentials=row.content.sections.credentials?await portfolioCredentials(row.userId,page,type,row.content.credentials):{items:[],more:false};
  await ensureGuestRevision(req,row);
  send(res,credentials);
});
async function renderPortfolioExport(row:Row,owner:boolean){
  const assetEligible=Boolean((row.assets?.avatar||row.assets?.banner)&&await qualifyingInternship(row.userId));
  const visible=publicPortfolioFields(row,assetEligible);
  const site=config.NODE_ENV==='development'?config.FRONTEND_URL:config.PUBLIC_SITE_URL;
  const api=config.NODE_ENV==='development'?'http://localhost:'+config.PORT:site;
  const [avatar,banner]=await Promise.all([
    portfolioPrintImage(visible.avatar?row.assets.avatar:undefined),
    portfolioPrintImage(visible.banner?row.assets.banner:undefined),
  ]);
  return portfolioPdf(visible,{
    site,avatar,banner,
    profileLink:owner?undefined:site+'/p/'+row.slug,
    resumeLink:visible.resume?api+'/api'+(owner?'/student/portfolio/assets/resume':visible.resume):undefined,
    certificates:row.content.sections.credentials?portfolioExportCredentials(row.userId,row.content.credentials):undefined,
  });
}
const exportLimiter=rateLimit({...limitOptions,windowMs:60_000,limit:12});
publicRouter.get('/:slug/pdf',exportLimiter,async(req,res)=>{
  const row=await guestRow(req);
  const bytes=await renderPortfolioExport(row,false);
  await ensureGuestRevision(req,row);
  res.attachment('DInterns-Portfolio.pdf').send(bytes);
});
ownerRouter.get('/pdf',rateLimit({...limitOptions,keyGenerator:perAccount,limit:12}),async(req,res)=>{
  const row=await requireRow(req);
  const bytes=await renderPortfolioExport(row,true);
  const current=await requireRow(req);
  ensure(String(current._id)===String(row._id)&&current.revision===row.revision,409,'The portfolio changed. Download it again.');
  res.attachment('DInterns-Portfolio.pdf').send(bytes);
});
async function ensureGuestRevision(req:Request,row:Row){
  const current=await guestRow(req);
  ensure(current.revision===row.revision&&String(current._id)===String(row._id),404,'Portfolio not found.');
  return current;
}
const publicAsset=async(row:Row,kind:AssetKind)=>{
  if(kind==='resume')return row.content.showResume?row.assets?.resume:undefined;
  return row.assets?.[kind]&&await qualifyingInternship(row.userId)?row.assets[kind]:undefined;
};
function sendFile(res:Response,kind:AssetKind,asset:PortfolioAsset,bytes:Buffer){
  if(kind==='resume')res.attachment('DInterns-Portfolio-Resume.pdf');
  res.type(kind==='resume'?'application/pdf':'image/'+asset.format).send(bytes);
}
publicRouter.get('/:slug/assets/:kind',async(req,res)=>{
  const kind=assetKind.parse(req.params.kind);
  const row=await guestRow(req),asset=await publicAsset(row,kind);
  ensure(asset,404,'Portfolio attachment not found.');
  const bytes=await readPortfolioAsset(asset,kind);
  const current=await ensureGuestRevision(req,row);
  ensure((await publicAsset(current,kind))?.id===asset.id,404,'Portfolio attachment not found.');
  sendFile(res,kind,asset,bytes);
});
ownerRouter.get('/assets/:kind',async(req,res)=>{
  const kind=assetKind.parse(req.params.kind),row=await requireRow(req);
  const asset=row.assets?.[kind];
  ensure(asset,404,'Portfolio attachment not found.');
  const bytes=await readPortfolioAsset(asset,kind);
  ensure((await requireRow(req)).assets?.[kind]?.id===asset.id,404,'Portfolio attachment not found.');
  sendFile(res,kind,asset,bytes);
});

export async function cleanFreePortfolios(now:Date,purge=false){
  const due={tier:'free',freeDeadline:{$lte:now},$expr:{$ne:['$freeDeadline',{$ifNull:['$freeNotifiedFor',null]}]}};
  const expired={tier:'free',freeDeadline:{$lte:new Date(now.getTime()-3*dayMs)}};
  const studentRows=(filter:typeof due|typeof expired)=>portfolios.aggregate<Row>([
    {$match:filter},
    {$sort:{freeDeadline:1,_id:1}},
    {$lookup:{from:users.collection.name,localField:'userId',foreignField:'_id',
      pipeline:[{$match:{role:'coordinator'}},{$project:{_id:1}}],as:'coordinator'}},
    {$match:{coordinator:{$size:0}}},{$limit:25},{$unset:'coordinator'},
  ]);
  const notices=await studentRows(due);
  for(const row of notices){
    if(!row.freeDeadline)continue;
    const deadline=purgeDeadline(row.freeDeadline);
    await transaction(async()=>{
      const marked=await portfolios.updateOne({...due,_id:row._id,revision:row.revision,freeDeadline:row.freeDeadline},{$set:{freeNotifiedFor:row.freeDeadline}});
      if(!marked.modifiedCount)return;
      const exact=deadline.toLocaleString('en-IN',{timeZone:'Asia/Kolkata',dateStyle:'long',timeStyle:'long'});
      const message=deadline>now?'Restore your portfolio by '+exact+' (India time) to keep your customizations.':
        'The portfolio restoration deadline passed on '+exact+' (India time).';
      await notify(row.userId,'Your portfolio is inactive',message,'/student/portfolio');
    });
  }
  const candidates=await studentRows(expired);
  let removed=0;
  if(purge)for(const row of candidates){
    removed+=await transaction(async()=>{
      const deleted=await portfolios.findOneAndDelete({...expired,_id:row._id,revision:row.revision,
        $or:[{paidUntil:{$exists:false}},{paidUntil:{$lte:now}}]}).lean<Row>();
      if(!deleted)return 0;
      await queuePortfolioAssets(deleted.assets);
      return 1;
    });
  }
  return {purgeCandidates:candidates.length,removed};
}
export async function expiredPortfolioStorage(now:Date){
  return portfolios.aggregate<{_id:'internship'|'paid';profiles:number;logicalBytes:number}>([
    {$match:{$or:[
      {tier:'internship','internshipClaim.until':{$lte:now}},
      {tier:'paid',paidUntil:{$lte:now}},
    ]}},
    {$group:{_id:'$tier',profiles:{$sum:1},logicalBytes:{$sum:{$bsonSize:'$$ROOT'}}}},
  ]);
}
export function startPortfolioWorker(){
  if(!portfolioEnabled)return ()=>{};
  let running=false;
  async function run(){
    if(running)return;
    running=true;
    try{
      if(!await portfolioSiteVisible())return;
      const now=new Date();
      const result=await cleanFreePortfolios(now,config.PORTFOLIO_PURGE_MODE==='enabled');
      if(result.purgeCandidates)console.info('Portfolio retention',config.PORTFOLIO_PURGE_MODE,result);
      const expired=await expiredPortfolioStorage(now);
      if(expired.length)console.info('Expired fixed-term portfolio storage',JSON.stringify(expired));
      await cleanPortfolioAssets(now);
      await portfolioCapacity();
    }catch(error){console.error('Portfolio maintenance failed',(error as Error)?.name);}
    finally{running=false;}
  }
  void run();
  const timer=setInterval(()=>void run(),dayMs);
  timer.unref();
  return ()=>clearInterval(timer);
}
