import mongoose from 'mongoose';
import {z} from 'zod';
import {email,ensure,string} from './http.js';
import {config,payuConfigured} from './config.js';
import {settings} from './models.js';

export const portfolioVisibility=(preference?:boolean)=>config.PORTFOLIO_ENABLED&&preference!==false;
export async function portfolioSiteVisible(){
  if(!config.PORTFOLIO_ENABLED)return false;
  const row=await settings.findOne({key:'main'}).select('showPortfolios').lean();
  return portfolioVisibility(row?.showPortfolios);
}

export const portfolioPlans={
  free:{about:250,skills:3,projects:3,contacts:2,profiles:2},
  internship:{about:1000,skills:10,projects:10,contacts:6,profiles:6},
  paid:{about:2500,skills:20,projects:20,contacts:16,profiles:16},
} as const;
export type Tier=keyof typeof portfolioPlans;
export const portfolioPaidProduct={
  amountInPaise:3900,years:3,
  salesEnabled:payuConfigured&&config.PORTFOLIO_ENABLED&&
    (config.PAYU_ENV==='live'||config.FRONTEND_URL!=='https://dinterns.online'),
  testMode:config.PAYU_ENV==='test',
} as const;
export const dayMs=86400000;
export const portfolioRecordCap=48*1024;
export const credentialOverrideCap=256;
export const portfolioAssetLimits={avatar:2*1024*1024,banner:3*1024*1024,resume:3*1024*1024};
export const assetKind=z.enum(['avatar','banner','resume']);
export type AssetKind=z.infer<typeof assetKind>;
export type PortfolioAsset={id:string;format:string};
export type PortfolioAssets=Partial<Record<AssetKind,PortfolioAsset>>;

export function yearsAfter(from:Date,years:number){
  const date=new Date(from);
  const month=date.getUTCMonth();
  date.setUTCFullYear(date.getUTCFullYear()+years);
  if(date.getUTCMonth()!==month)date.setUTCDate(0);
  return date;
}
export const freeDeadline=(now:Date)=>new Date(now.getTime()+90*dayMs);
export const purgeDeadline=(due:Date)=>new Date(due.getTime()+3*dayMs);
export type PortfolioTerm={tier:Tier;paidUntil?:Date;paidTestMode?:boolean;internshipClaim?:{until:Date;certificateId:string;claimedAt?:Date};freeDeadline?:Date};
export function portfolioState(row:PortfolioTerm,now:Date){
  if(row.tier==='free'){
    const due=row.freeDeadline;
    if(!due||due>now)return {tier:'free',status:'active',deadline:due} as const;
    const deadline=purgeDeadline(due);
    return {tier:'free',status:now<deadline?'inactive':'expired',deadline} as const;
  }
  if(row.paidUntil&&row.paidUntil>now&&(!row.paidTestMode||config.PAYU_ENV==='test'))
    return {tier:'paid',status:'active',deadline:row.paidUntil} as const;
  if(row.tier==='internship'&&row.internshipClaim?.until&&row.internshipClaim.until>now)
    return {tier:'internship',status:'active',deadline:row.internshipClaim.until} as const;
  return {tier:row.tier,status:'expired',deadline:row.tier==='paid'?row.paidUntil:row.internshipClaim?.until} as const;
}

const optional=(max:number)=>string(0,max);
export const credentialId=z.string().regex(/^DI\/(?:[A-Z0-9]{2,8}\/\d{6}|EXAM\/[A-F0-9]{16}|LAB\/[A-F0-9]{20})$/);
export const httpsLink=z.url({protocol:/^https$/}).max(512).refine(value=>{
  if(!URL.canParse(value))return false;
  const url=new URL(value);
  return !url.username&&!url.password&&!/[\u0000-\u0020\u007f]/.test(value)&&url.hostname.includes('.');
},'Enter a valid HTTPS link');
const optionalLink=z.union([z.literal(''),httpsLink]);
const label=string(1,36);
const phone=z.string().regex(/^\+[1-9]\d{7,14}$/,'Use an international number such as +919876543210');
const contact=z.discriminatedUnion('type',[
  z.object({type:z.literal('email'),label,value:email,visible:z.boolean()}).strict(),
  ...(['phone','whatsapp'] as const).map(type=>z.object({type:z.literal(type),label,value:phone,visible:z.boolean()}).strict()),
  z.object({type:z.literal('custom'),label,value:httpsLink,visible:z.boolean()}).strict(),
]);
const profile=z.object({label,url:httpsLink,visible:z.boolean()}).strict();
const project=z.object({title:string(1,80),description:optional(360),stack:optional(90),repo:optionalLink,demo:optionalLink,visible:z.boolean()}).strict();

export const portfolioContent=z.object({
  name:string(1,90),headline:optional(90),location:optional(90),intro:optional(160),about:optional(2500),
  skills:z.array(z.object({label:string(1,36),visible:z.boolean()}).strict()).max(20)
    .transform(values=>[...new Map(values.map(value=>[value.label.toLowerCase(),value])).values()]),
  projects:z.array(project).max(20),contacts:z.array(contact).max(16),profiles:z.array(profile).max(16),
  sections:z.object({credentials:z.boolean(),about:z.boolean(),skills:z.boolean(),projects:z.boolean(),contacts:z.boolean(),profiles:z.boolean()}).strict(),
  credentials:z.object({
    all:z.boolean(),
    ids:z.array(credentialId).max(credentialOverrideCap).transform(values=>[...new Set(values)]),
    order:z.array(credentialId).max(credentialOverrideCap).transform(values=>[...new Set(values)]).default([]),
  }).strict(),
  showResume:z.boolean(),
}).strict();
export type PortfolioContent=z.infer<typeof portfolioContent>;
export const newPortfolio=():PortfolioContent=>({
  name:'',headline:'',location:'',intro:'',about:'',skills:[],projects:[],contacts:[],profiles:[],
  sections:{credentials:true,about:true,skills:true,projects:true,contacts:true,profiles:true},credentials:{all:false,ids:[],order:[]},showResume:false,
});
export function profileCategory(link:string){
  const {hostname,pathname}=new URL(link);
  if(['github.com','www.github.com'].includes(hostname)&&/^\/[a-z\d-]+\/?$/i.test(pathname))return 'github';
  if(['linkedin.com','www.linkedin.com'].includes(hostname)&&/^\/in\/[a-z\d%-]+\/?$/i.test(pathname))return 'linkedin';
  return null;
}
// Retain entries in the owner's order without changing visibility.
export function trimPortfolio(data:PortfolioContent,tier:Tier):PortfolioContent{
  const limits=portfolioPlans[tier];
  const contacts=tier==='free'?data.contacts.filter((item,i,all)=>
    (item.type==='email'||item.type==='phone')&&all.findIndex(other=>other.type===item.type)===i):data.contacts;
  const profiles=tier==='free'?data.profiles.filter((item,i,all)=>{
    const category=profileCategory(item.url);
    return category&&all.findIndex(other=>profileCategory(other.url)===category)===i;
  }):data.profiles;
  return {...data,about:data.about.slice(0,limits.about).replace(/[\uD800-\uDBFF]$/,''),
    skills:data.skills.slice(0,limits.skills),projects:data.projects.slice(0,limits.projects),
    contacts:contacts.slice(0,limits.contacts),profiles:profiles.slice(0,limits.profiles)};
}
export function portfolioViolations(data:PortfolioContent,tier:Tier){
  const plan=portfolioPlans[tier];
  const issues:string[]=[];
  if(data.about.length>plan.about)issues.push('About Me exceeds '+plan.about+' characters.');
  for(const field of ['skills','projects','contacts','profiles'] as const){
    if(data[field].length>plan[field])issues.push(field[0].toUpperCase()+field.slice(1)+' exceeds '+plan[field]+' items.');
  }
  if(tier==='free'){
    const methods=data.contacts.map(item=>item.type);
    if(methods.some(type=>type!=='email'&&type!=='phone')||new Set(methods).size!==methods.length)issues.push('Free allows one email address and one phone number.');
    const categories=data.profiles.map(item=>profileCategory(item.url));
    if(categories.includes(null)||new Set(categories).size!==categories.length)issues.push('Free allows one GitHub profile and one LinkedIn profile.');
  }
  return issues;
}
export function enforcePortfolioCap(record:Record<string,unknown>){
  ensure(mongoose.mongo.BSON.calculateObjectSize(record)<=portfolioRecordCap,413,'This portfolio exceeds its total storage limit. Shorten some entries and retry.');
}
