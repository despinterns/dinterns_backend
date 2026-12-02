import {Router,type Request,type Response} from 'express';
import {randomUUID} from 'node:crypto';
import {rateLimit} from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import QRCode from 'qrcode';
import {z} from 'zod';
import {audit,duplicate,ensure,oid,send,string} from './http.js';
import {companyPayoutArchives,companyPayoutExpenses,companyPayoutMonths,companyPayoutSettings,payuSettlements,transaction,users} from './models.js';
import {adjacentPayoutMonth,buildPayoutReport,distributionReport,indiaDate,payoutDate,payoutDefaults,payoutMonth,payoutSettingsInput,payoutWindow,unallocatedSettlements,type PayoutReport,type Transfer} from './company-payout-report.js';
import {readPayuSettlements,settlementSyncConfigured} from './payu-settlements.js';
import {excelType,payoutPdf,payoutPdfName,payoutWorkbook,workbookName} from './company-payout-archive.js';
import {cloudStorageConfigured,fetchPayoutPdf,removePayoutPdf,uploadPayoutPdf} from './storage.js';
import {servePdf} from './documents.js';
import {upiAddress} from './employees.js';

const settingsId='main';
const managerFilter=(req:Request)=>({_id:settingsId,managerId:req.account._id});
const thisMonth=()=>indiaDate().slice(0,7);
function requestedMonth(value:unknown){
  const month=payoutMonth.parse(value??thisMonth());
  ensure(month<=thisMonth(),400,'Choose the current or an earlier month');
  return month;
}

export const payoutAccess=Router();
payoutAccess.get('/',async(req,res)=>{
  const row=await companyPayoutSettings.findById(settingsId).select('managerId').lean();
  send(res,{manager:String(row?.managerId??'')===String(req.account._id),signInAvailable:!row?.managerId});
});
payoutAccess.post('/sign-in',rateLimit({windowMs:15*60_000,limit:10,keyGenerator:req=>'payout:'+req.account._id}),async(req,res)=>{
  const {password}=z.object({password:z.string().min(1).max(100)}).strict().parse(req.body);
  ensure(!await companyPayoutSettings.exists({_id:settingsId,managerId:{$exists:true}}),409,'A payout manager has already been assigned');
  const admin=await users.findOne({_id:req.account._id,role:'admin',accountStatus:'active'}).select('+passwordHash');
  ensure(admin?.passwordHash&&await bcrypt.compare(password,admin.passwordHash),403,'Current admin password is incorrect');
  await companyPayoutSettings.updateOne({_id:settingsId},{$setOnInsert:{...payoutDefaults,revision:0}},{upsert:true});
  await transaction(async()=>{
    ensure(await users.exists({_id:admin._id,role:'admin',accountStatus:'active',passwordHash:admin.passwordHash}),403,'Sign in with your current admin password');
    const result=await companyPayoutSettings.updateOne({_id:settingsId,managerId:{$exists:false}},{$set:{managerId:req.account._id}});
    ensure(result.modifiedCount,409,'A payout manager has already been assigned');
    await audit(req.account._id,'payout.manager_sign_in',settingsId);
  });
  send(res,{manager:true});
});

export const companyPayouts=Router();
companyPayouts.use(async(req,_res,next)=>{
  ensure(await companyPayoutSettings.exists(managerFilter(req)),403,'Only the payout manager can access company payouts');
  next();
});
companyPayouts.get('/settings',async(req,res)=>{
  const [settings,admins,employees]=await Promise.all([
    companyPayoutSettings.findOne(managerFilter(req)).select('taxBps gstBps allocations revision -_id').lean(),
    users.find({_id:{$ne:req.account._id},role:'admin',accountStatus:'active'}).select('fullName email').sort({fullName:1}).lean(),
    users.find({role:'employee',accountStatus:'active'}).select('fullName email employeeUpiId').sort({fullName:1}).lean(),
  ]);
  ensure(settings,403,'The payout manager has changed');
  send(res,{settings,admins,employees});
});
companyPayouts.patch('/settings',async(req,res)=>{
  const {revision,...settings}=payoutSettingsInput.parse(req.body);
  const employees=settings.allocations.flatMap(row=>row.userId?[row.userId]:[]);
  ensure(await users.countDocuments({_id:{$in:employees},role:'employee',accountStatus:'active'})===employees.length,400,'Choose active employees for staff allocations');
  await transaction(async()=>{
    const result=await companyPayoutSettings.updateOne({...managerFilter(req),revision},{$set:settings,$inc:{revision:1}});
    ensure(result.modifiedCount,409,'Payout settings changed. Refresh and try again');
    await audit(req.account._id,'payout.settings',settingsId);
  });
  send(res,{saved:true});
});
companyPayouts.post('/transfer-manager',async(req,res)=>{
  const {adminId}=z.object({adminId:oid}).strict().parse(req.body);
  ensure(String(req.account._id)!==adminId,400,'Select a different administrator');
  await transaction(async()=>{
    ensure(await users.exists({_id:adminId,role:'admin',accountStatus:'active'}),400,'Select an active administrator');
    const result=await companyPayoutSettings.updateOne(managerFilter(req),{$set:{managerId:adminId},$inc:{revision:1}});
    ensure(result.modifiedCount,409,'The payout manager has already changed');
    await audit(req.account._id,'payout.manager_transfer',adminId);
  });
  send(res,{transferred:true});
});

async function readPayout(month:string){
  const archived=await companyPayoutArchives.findById(month).lean();
  if(archived)return {status:'archived',report:distributionReport(archived.report)};
  const draft=await companyPayoutMonths.findById(month).lean();
  if(draft)return {status:draft.pdfUploadId?'archiving':'locked',report:distributionReport({...draft.report,transfers:draft.transfers})};
  const settings=await companyPayoutSettings.findById(settingsId).lean();
  return {status:'open',report:await buildPayoutReport(month,settings?{
    taxBps:settings.taxBps,gstBps:settings.gstBps,allocations:settings.allocations,
  }:payoutDefaults,settlementSyncConfigured||Boolean(settings?.settlementStartMonth))};
}

async function payoutSchedule(){
  const currentMonth=thisMonth();
  const setup=await companyPayoutSettings.findById(settingsId).select('createdAt').lean();
  const oldestDraft=await companyPayoutMonths.findOne().sort({_id:1}).select('_id').lean();
  const firstMonth=adjacentPayoutMonth(setup?.createdAt?indiaDate(setup.createdAt).slice(0,7):currentMonth,-1);
  const draftMonth=oldestDraft?String(oldestDraft._id):firstMonth;
  let activeMonth=draftMonth<firstMonth?draftMonth:firstMonth;
  const archived=new Set(await companyPayoutArchives.distinct('_id',{_id:{$gte:activeMonth,$lt:currentMonth}}));
  while(activeMonth<currentMonth&&archived.has(activeMonth))activeMonth=adjacentPayoutMonth(activeMonth,1);
  return {activeMonth,currentMonth,payOn:payoutDate(activeMonth)};
}

async function requirePayoutMonth(month:string){
  const {activeMonth}=await payoutSchedule();
  ensure(month===activeMonth,409,'Finish and archive the active payout month before processing the next one');
  ensure(payoutWindow(month),409,'Payouts open on the 4th of the following month (IST)');
}

function outstanding(report:PayoutReport,transfers=report.transfers){
  const paid=new Set(transfers.map(item=>item.allocationId));
  return report.rows.filter(row=>row.upiId&&row.amount>0&&!paid.has(row.id));
}

companyPayouts.get('/schedule',async(_req,res)=>send(res,await payoutSchedule()));

async function serializeLedger(req:Request){
  const settings=await companyPayoutSettings.findOneAndUpdate(managerFilter(req),{$inc:{ledgerRevision:1}},{timestamps:false,new:true});
  ensure(settings,403,'The payout manager has changed');
  return settings;
}
async function requireOpenLedger(month:string){
  ensure(!await companyPayoutMonths.exists({_id:month})&&!await companyPayoutArchives.exists({_id:month}),
    409,'This payout month is locked');
}
const syncIsCurrent=(month:string,syncedMonth?:string,syncedOn?:string)=>
  syncedMonth===month&&syncedOn===indiaDate();

companyPayouts.post('/months/:month/sync-settlements',async(req,res)=>{
  const month=requestedMonth(req.params.month),today=indiaDate();
  ensure(settlementSyncConfigured,503,'Configure live PayU credentials to sync bank settlements');
  ensure(month===(await payoutSchedule()).activeMonth,409,'Sync settlements from the active payout month');
  await requireOpenLedger(month);
  const settings=await companyPayoutSettings.findOne(managerFilter(req)).select('settlementStartMonth unmatchedSettlementDays').lean();
  ensure(settings,403,'The payout manager has changed');
  const firstMonth=settings.settlementStartMonth??month;
  const {entries,unmatched,unmatchedDays}=await readPayuSettlements(month,today,firstMonth,settings.unmatchedSettlementDays);
  await transaction(async()=>{
    await serializeLedger(req);
    await requireOpenLedger(month);
    ensure(month===(await payoutSchedule()).activeMonth,409,'The active payout month changed. Reload and retry');
    if(entries.length)await payuSettlements.bulkWrite(entries.map(entry=>({
      updateOne:{filter:{_id:entry._id},update:{$setOnInsert:entry},upsert:true,timestamps:false},
    })));
    await companyPayoutSettings.updateOne(managerFilter(req),{$set:{
      settlementStartMonth:firstMonth,syncedMonth:month,syncedOn:today,unmatchedSettlements:unmatched,unmatchedSettlementDays:unmatchedDays,
    }},{timestamps:false});
    await audit(req.account._id,'payout.settlement_sync',month,{entries:entries.length,unmatched});
  });
  send(res,{syncedOn:today,unmatched});
});

const expenseInput=z.object({
  date:z.iso.date(),category:string(2,80),note:string(0,280).default(''),
  amount:z.number().int().min(-100_000_000_000).max(100_000_000_000).refine(amount=>amount!==0,'Enter an amount greater than zero'),
}).strict();
companyPayouts.post('/months/:month/expenses',async(req,res)=>{
  const month=requestedMonth(req.params.month),input=expenseInput.parse(req.body);
  ensure(input.date.startsWith(month+'-')&&input.date<=indiaDate(),400,'Choose a past or current date in the reporting month');
  await transaction(async()=>{
    await serializeLedger(req);
    await requireOpenLedger(month);
    const expense=await companyPayoutExpenses.create({month,...input,revision:0});
    await audit(req.account._id,'payout.expense_add',expense._id,{month,amount:input.amount});
  });
  send(res,{saved:true},201);
});
companyPayouts.patch('/months/:month/expenses/:id',async(req,res)=>{
  const month=requestedMonth(req.params.month),_id=oid.parse(req.params.id);
  const {revision,...input}=expenseInput.extend({revision:z.number().int().nonnegative()}).parse(req.body);
  ensure(input.date.startsWith(month+'-')&&input.date<=indiaDate(),400,'Choose a past or current date in the reporting month');
  await transaction(async()=>{
    await serializeLedger(req);
    await requireOpenLedger(month);
    const updated=await companyPayoutExpenses.findOneAndUpdate({_id,month,revision},{$set:input,$inc:{revision:1}});
    ensure(updated,409,'The expense changed. Refresh the report and retry');
    await audit(req.account._id,'payout.expense_edit',_id,{month,previousAmount:updated.amount,amount:input.amount});
  });
  send(res,{saved:true});
});
// Call within a transaction. Historic amounts stop changing once a payout or archive starts.
async function lockMonth(req:Request,month:string){
  const settings=await serializeLedger(req);
  ensure(!await companyPayoutArchives.exists({_id:month}),409,'This month has already been archived');
  const existing=await companyPayoutMonths.findById(month);
  if(existing)return existing;
  ensure(!(settlementSyncConfigured||settings.settlementStartMonth)||syncIsCurrent(month,settings.syncedMonth,settings.syncedOn),
    409,'Sync PayU settlements today before locking this payout');
  const {report}=await readPayout(month);
  if(report.settlement?.entries.length)await payuSettlements.updateMany({_id:{$in:report.settlement.entries.map(entry=>entry._id)},...unallocatedSettlements(month)},
    {$set:{payoutMonth:month}},{timestamps:false});
  return companyPayoutMonths.findOneAndUpdate({_id:month},{$setOnInsert:{report,transfers:[],revision:0}},{upsert:true,new:true});
}

companyPayouts.get('/months/:month',async(req,res)=>{
  const month=requestedMonth(req.params.month);
  const [view,totals,schedule,settings]=await Promise.all([
    readPayout(month),companyPayoutArchives.aggregate([{$group:{_id:null,reserve:{$sum:'$report.reserve'}}}]),payoutSchedule(),
    companyPayoutSettings.findOne(managerFilter(req)).select('syncedOn syncedMonth unmatchedSettlements').lean(),
  ]);
  const settlementSynced=!view.report.settlement||view.status!=='open'||syncIsCurrent(month,settings?.syncedMonth,settings?.syncedOn);
  const ready=payoutWindow(month)&&month===schedule.activeMonth&&view.status!=='archived'&&settlementSynced;
  send(res,{...view,...schedule,payOn:payoutDate(month),archivedReserve:totals[0]?.reserve??0,
    canPay:ready&&view.status!=='archiving',canClose:ready&&!outstanding(view.report).length,archiveConfigured:cloudStorageConfigured,
    settlementConfigured:settlementSyncConfigured,settlementSynced,
    settlementSyncDate:settings?.syncedMonth===month?settings.syncedOn:undefined,
    unmatchedSettlements:settings?.syncedMonth===month?settings.unmatchedSettlements:undefined});
});

function payableRow(report:PayoutReport,rowId:string){
  const row=report.rows.find(item=>item.id===rowId);
  ensure(row&&row.id!=='coordinators'&&row.upiId&&row.amount>0,409,'A positive allocation and a UPI ID are required');
  return {...row,upiId:row.upiId};
}

companyPayouts.post('/months/:month/pay/:allocation/prepare',async(req,res)=>{
  const month=requestedMonth(req.params.month);
  const allocation=z.string().uuid().parse(req.params.allocation);
  await requirePayoutMonth(month);
  const row=await transaction(async()=>{
    const locked=await lockMonth(req,month);
    ensure(locked&&!locked.pdfUploadId,409,'This month is being archived');
    ensure(!locked.transfers.some((item:Transfer)=>item.allocationId===allocation),409,'This payout has already been recorded');
    return payableRow(locked.report,allocation);
  });
  const data=new URLSearchParams({pa:row.upiId,pn:row.recipient??row.label,am:(row.amount/100).toFixed(2),cu:'INR',tn:'DInterns payout '+month});
  const upiUrl='upi://pay?'+data.toString().replaceAll('+','%20');
  const qr=await QRCode.toDataURL(upiUrl,{width:230,margin:4});
  send(res,{amount:row.amount,upiId:row.upiId,recipient:row.recipient??row.label,qr,upiUrl});
});
companyPayouts.post('/months/:month/pay/:allocation',async(req,res)=>{
  const month=requestedMonth(req.params.month),allocationId=z.string().uuid().parse(req.params.allocation);
  const {reference,amount}=z.object({reference:string(3,100).transform(value=>value.toUpperCase()),amount:z.number().int().positive()}).strict().parse(req.body);
  await requirePayoutMonth(month);
  await transaction(async()=>{
    const locked=await companyPayoutMonths.findById(month);
    ensure(locked&&!locked.pdfUploadId,409,'Open this payout before recording a transfer');
    const row=payableRow(locked.report,allocationId);
    ensure(row.amount===amount,409,'The payout amount changed. Reopen the payout');
    ensure(!locked.transfers.some((item:Transfer)=>item.allocationId===allocationId||item.reference===reference)&&
      !await companyPayoutArchives.exists({'report.transfers.reference':reference}),409,'That payout or transfer reference is already recorded');
    await companyPayoutMonths.updateOne({_id:month},{$push:{transfers:{allocationId,reference,amount,recordedAt:new Date().toISOString()}},$inc:{revision:1}});
    await audit(req.account._id,'payout.record',month,{allocationId,amount,reference});
  });
  send(res,{recorded:true});
});

function serveWorkbook(res:Response,month:string,bytes:Buffer){
  res.set({'Content-Type':excelType,'Content-Disposition':'attachment; filename="'+workbookName(month)+'"'});
  res.send(bytes);
}
companyPayouts.get('/months/:month/export',async(req,res)=>{
  const month=requestedMonth(req.params.month);
  serveWorkbook(res,month,await payoutWorkbook((await readPayout(month)).report));
});

const payoutAssetId=(month:string)=>'dinterns/payout-reports/'+month+'/'+randomUUID()+'.pdf';
async function savePayoutPdf(id:string,report:PayoutReport){
  await uploadPayoutPdf(id,await payoutPdf(report));
  return fetchPayoutPdf(id);
}
companyPayouts.get('/history',async(_req,res)=>{
  const rows=await companyPayoutArchives.find({pdfDeletedAt:{$exists:false}})
    .select('_id closedAt pdfAssetId pdfDeletePending report.gross report.distributable report.net report.reserve report.rows')
    .sort({_id:-1}).lean();
  send(res,{archiveConfigured:cloudStorageConfigured,items:rows.map(row=>({
    month:row._id,closedAt:row.closedAt,pdfAvailable:Boolean(row.pdfAssetId),pdfDeletePending:Boolean(row.pdfDeletePending),
    gross:row.report.gross,reserve:row.report.reserve,
    distributable:row.report.distributable??Math.max(0,row.report.net-(row.report.rows.find((item:{id:string;amount:number})=>item.id==='coordinators')?.amount??0)),
  }))});
});
companyPayouts.get('/history/:month/pdf',async(req,res)=>{
  const month=payoutMonth.parse(req.params.month);
  const row=await companyPayoutArchives.findOne({_id:month,pdfDeletePending:{$ne:true},pdfDeletedAt:{$exists:false}}).select('pdfAssetId').lean();
  ensure(row?.pdfAssetId,404,'There is no stored payout PDF for this month');
  servePdf(req,res,await fetchPayoutPdf(row.pdfAssetId),payoutPdfName(month));
});
companyPayouts.post('/history/:month/pdf',async(req,res)=>{
  const month=payoutMonth.parse(req.params.month);
  ensure(cloudStorageConfigured,503,'Configure Cloudinary on the backend to archive payout PDFs');
  const row=await companyPayoutArchives.findOneAndUpdate({_id:month,pdfAssetId:{$exists:false},pdfUploadId:{$exists:false},pdfDeletedAt:{$exists:false}},
    {$set:{pdfUploadId:payoutAssetId(month)}},{new:true})??await companyPayoutArchives.findById(month);
  ensure(row,404,'Archived month not found');
  ensure(!row.pdfDeletePending&&!row.pdfDeletedAt,409,'This payout PDF has been removed or is being deleted');
  if(!row.pdfAssetId){
    ensure(row.pdfUploadId,409,'The PDF archive changed. Refresh and try again');
    await savePayoutPdf(row.pdfUploadId,row.report);
    await companyPayoutArchives.updateOne({_id:month,pdfUploadId:row.pdfUploadId},{$set:{pdfAssetId:row.pdfUploadId},$unset:{pdfUploadId:1}});
  }
  send(res,{pdfAvailable:true});
});
companyPayouts.delete('/history/:month/pdf',async(req,res)=>{
  const month=payoutMonth.parse(req.params.month);
  const {confirmMonth}=z.object({confirmMonth:payoutMonth}).strict().parse(req.body);
  ensure(confirmMonth===month,400,'Enter the selected month to confirm PDF deletion');
  ensure(cloudStorageConfigured,503,'Cloudinary is not configured on the backend');
  const row=await companyPayoutArchives.findOneAndUpdate({_id:month,pdfAssetId:{$exists:true},pdfDeletedAt:{$exists:false}},
    {$set:{pdfDeletePending:true}},{new:true}).select('pdfAssetId').lean();
  if(!row){
    ensure(await companyPayoutArchives.exists({_id:month,pdfDeletedAt:{$exists:true}}),404,'There is no stored payout PDF for this month');
    return send(res,{deleted:true});
  }
  await removePayoutPdf(row.pdfAssetId);
  await transaction(async()=>{
    const deleted=await companyPayoutArchives.updateOne({_id:month,pdfAssetId:row.pdfAssetId,pdfDeletePending:true},
      {$unset:{pdfAssetId:1,pdfUploadId:1,pdfDeletePending:1},$set:{pdfDeletedAt:new Date()}});
    if(deleted.modifiedCount)await audit(req.account._id,'payout.pdf_delete',month);
  });
  send(res,{deleted:true});
});

companyPayouts.post('/months/:month/close',async(req,res)=>{
  const month=requestedMonth(req.params.month);
  ensure(month<thisMonth(),409,'Close the month after it has ended');
  const {confirmMonth}=z.object({confirmMonth:payoutMonth}).strict().parse(req.body);
  ensure(confirmMonth===month,400,'Enter the selected month to confirm');
  const finished=await companyPayoutArchives.findById(month).lean();
  if(finished){
    ensure(!finished.pdfDeletePending&&!finished.pdfDeletedAt,409,'This payout PDF has been removed or is being deleted');
    ensure(finished.pdfAssetId,409,'Archive the PDF for this month from Payment History');
    return servePdf(req,res,await fetchPayoutPdf(finished.pdfAssetId),payoutPdfName(month));
  }
  await requirePayoutMonth(month);
  ensure(!outstanding((await readPayout(month)).report).length,409,'Record all payable transfers before archiving this month');
  ensure(cloudStorageConfigured,503,'Configure Cloudinary on the backend to archive payout PDFs');
  const row=await transaction(async()=>{
    const locked=await lockMonth(req,month);
    ensure(locked&&!outstanding(locked.report,locked.transfers).length,409,'Record all payable transfers before archiving this month');
    if(!locked.pdfUploadId){
      locked.pdfUploadId=payoutAssetId(month);
      await locked.save();
    }
    return locked;
  });
  const report:PayoutReport={...row.report,transfers:row.transfers};
  const pdfAssetId=row.pdfUploadId;
  const bytes=await savePayoutPdf(pdfAssetId,report);
  try{
    await transaction(async()=>{
      if(await companyPayoutArchives.exists({_id:month}))return;
      await companyPayoutArchives.create({_id:month,report,pdfAssetId,closedAt:new Date()});
      await companyPayoutMonths.deleteOne({_id:month,pdfUploadId:pdfAssetId});
      await audit(req.account._id,'payout.month_close',month);
    });
  }catch(error){
    if(!duplicate(error)||!await companyPayoutArchives.exists({_id:month,pdfAssetId}))throw error;
  }
  servePdf(req,res,bytes,payoutPdfName(month));
});

export const employeePayout=Router();
employeePayout.get('/',async(req,res)=>{
  const month=requestedMonth(req.query.month),view=await readPayout(month);
  const rows=view.report.rows.filter(row=>row.kind==='employee'&&row.userId===String(req.account._id)).map(row=>({
    id:row.id,label:row.label,amount:row.amount,redirected:row.redirected,
    paid:view.report.transfers.find(transfer=>transfer.allocationId===row.id),
  }));
  const employee=await users.findById(req.account._id).select('employeeUpiId').lean();
  send(res,{month,currentMonth:thisMonth(),status:view.status,rows,upiId:employee?.employeeUpiId});
});
employeePayout.patch('/upi',async(req,res)=>{
  const {upiId}=z.object({upiId:upiAddress}).strict().parse(req.body);
  await users.updateOne({_id:req.account._id,role:'employee'},{$set:{employeeUpiId:upiId}});
  send(res,{upiId});
});
