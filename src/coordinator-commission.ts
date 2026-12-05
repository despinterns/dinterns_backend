import {Router} from 'express';
import {z} from 'zod';
import {config} from './config.js';
import {audit,noStore,send,string} from './http.js';
import {settings,transaction} from './models.js';

export const commissionProducts=['internship','skill','virtual-lab'] as const;
export type CommissionProduct=typeof commissionProducts[number];
const percent=z.number().min(0).max(100);
const commissionRow=z.object({
  product:z.enum(commissionProducts),label:string(2,100),originalPaise:z.number().int().positive().max(100_000_000),
  taxPercent:percent,commissionPercent:percent,
}).strict();
const commissionSettings=z.object({
  payoutDay:z.number().int().min(1).max(31),
  rows:z.array(commissionRow).max(commissionProducts.length).refine(rows=>new Set(rows.map(row=>row.product)).size===rows.length,'Each product can appear once'),
}).strict();
type CommissionRow=z.infer<typeof commissionRow>;
const defaults:z.infer<typeof commissionSettings>={
  payoutDay:1,
  rows:[
    {product:'internship',label:'Internship Certificate',originalPaise:config.CERTIFICATE_FEE_PAISE,taxPercent:0,commissionPercent:10},
    {product:'skill',label:'Skill Exam Certificate',originalPaise:2900,taxPercent:0,commissionPercent:10},
  ],
};
export function commissionAmounts(rule:CommissionRow,paidPaise=rule.originalPaise){
  const eligiblePaise=Math.min(paidPaise,rule.originalPaise);
  const receivingPaise=eligiblePaise-Math.round(eligiblePaise*rule.taxPercent/100);
  return {receivingPaise,commissionPaise:Math.round(receivingPaise*rule.commissionPercent/100)};
}
export async function readCommissionSettings(){
  const config=await settings.findOne({key:'main'}).select('coordinatorCommission').lean();
  const parsed=commissionSettings.safeParse(config?.coordinatorCommission);
  const {rows,payoutDay}=parsed.success?parsed.data:defaults;
  return {payoutDay,rows:rows.map(row=>({...row,...commissionAmounts(row)}))};
}
export const publicCommission=Router();
publicCommission.get('/',async(_req,res)=>{noStore(res);send(res,await readCommissionSettings());});
export const adminCommission=Router();
adminCommission.get('/',async(_req,res)=>send(res,await readCommissionSettings()));
adminCommission.patch('/',async(req,res)=>{
  const input=commissionSettings.parse(req.body);
  await transaction(async()=>{
    await settings.updateOne({key:'main'},{$set:{coordinatorCommission:input}},{upsert:true});
    await audit(req.account._id,'coordinator.commission_settings','main');
  });
  send(res,await readCommissionSettings());
});
