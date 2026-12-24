import {readCommissionSettings} from './coordinator-commission.js';
import {Router,type Request,type Response} from 'express';
import {randomUUID} from 'node:crypto';
import {rateLimit} from 'express-rate-limit';
import {limitOptions} from './request-limits.js';
import bcrypt from 'bcryptjs';
import QRCode from 'qrcode';
import {z} from 'zod';
import {queueAddressMail} from './email.js';
import {payoutReceipt} from './payout-email.js';
import {audit,duplicate,ensure,oid,send,string,email} from './http.js';
import {companyPayoutArchives,companyPayoutMonths,companyPayoutSettings,employeePayoutHistory,transaction,users} from './models.js';
import {adjacentPayoutMonth,buildPayoutReport,distributionReport,indiaDate,monthlyPayDate,nextPayDate,payoutDefaults,payoutMonth,payoutSettingsInput,type PayoutReport,type Transfer} from './company-payout-report.js';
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
payoutAccess.post('/sign-in',rateLimit({...limitOptions,windowMs:15*60_000,limit:10,keyGenerator:req=>'payout:'+req.account._id}),async(req,res)=>{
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
  }:payoutDefaults)};
}

async function payoutSchedule(){
  const currentMonth=thisMonth();
  const [{payoutDay},setup,oldestDraft]=await Promise.all([
    readCommissionSettings(),
    companyPayoutSettings.findById(settingsId).select('createdAt').lean(),
    companyPayoutMonths.findOne().sort({_id:1}).select('_id').lean(),
  ]);
  const firstMonth=adjacentPayoutMonth(setup?.createdAt?indiaDate(setup.createdAt).slice(0,7):currentMonth,-1);
  const draftMonth=oldestDraft?String(oldestDraft._id):firstMonth;
  let activeMonth=draftMonth<firstMonth?draftMonth:firstMonth;
  const archived=new Set(await companyPayoutArchives.distinct('_id',{_id:{$gte:activeMonth,$lt:currentMonth}}));
  while(activeMonth<currentMonth&&archived.has(activeMonth))activeMonth=adjacentPayoutMonth(activeMonth,1);
  return {activeMonth,currentMonth,payoutDay,payOn:nextPayDate(payoutDay,indiaDate(),activeMonth)};
}

async function requirePayoutMonth(month:string,archive=false){
  const {activeMonth,payOn,payoutDay}=await payoutSchedule();
  ensure(month===activeMonth,409,'Finish and archive the active payout month before processing the next one');
  const first=monthlyPayDate(adjacentPayoutMonth(month,1),payoutDay);
  ensure(archive?indiaDate()>=first:indiaDate()===payOn,409,'Payouts open on '+(archive?first:payOn)+' (IST)');
}

function outstanding(report:PayoutReport,transfers=report.transfers){
  const paid=new Set(transfers.map(item=>item.allocationId));
  return report.rows.filter(row=>row.upiId&&row.amount>0&&!paid.has(row.id));
}

companyPayouts.get('/schedule',async(_req,res)=>send(res,await payoutSchedule()));

// Call within a transaction. Historic amounts stop changing once a payout or archive starts.
async function lockMonth(month:string){
  ensure(!await companyPayoutArchives.exists({_id:month}),409,'This month has already been archived');
  const existing=await companyPayoutMonths.findById(month);
  if(existing)return existing;
  const {report}=await readPayout(month);
  return companyPayoutMonths.findOneAndUpdate({_id:month},{$setOnInsert:{report,transfers:[],revision:0}},{upsert:true,new:true});
}

companyPayouts.get('/months/:month',async(req,res)=>{
  const month=requestedMonth(req.params.month);
  const [view,totals,schedule]=await Promise.all([
    readPayout(month),companyPayoutArchives.aggregate([{$group:{_id:null,reserve:{$sum:'$report.reserve'}}}]),payoutSchedule(),
  ]);
  const today=indiaDate(),payOn=nextPayDate(schedule.payoutDay,today,month);
  const ready=month===schedule.activeMonth&&view.status!=='archived'&&today>=monthlyPayDate(adjacentPayoutMonth(month,1),schedule.payoutDay);
  send(res,{...view,...schedule,payOn,archivedReserve:totals[0]?.reserve??0,
    canPay:ready&&today===payOn&&view.status!=='archiving',canClose:ready&&!outstanding(view.report).length,archiveConfigured:cloudStorageConfigured});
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
    const locked=await lockMonth(month);
    ensure(locked&&!locked.pdfUploadId,409,'This month is being archived');
    ensure(!locked.transfers.some((item:Transfer)=>item.allocationId===allocation),409,'This payout has already been recorded');
    return payableRow(locked.report,allocation);
  });
  const data=new URLSearchParams({pa:row.upiId,pn:row.recipient??row.label,am:(row.amount/100).toFixed(2),cu:'INR',tn:'DInterns payout '+month});
  const upiUrl='upi://pay?'+data.toString().replaceAll('+','%20');
  const qr=await QRCode.toDataURL(upiUrl,{width:230,margin:4});
  const needsReceiptEmail=row.kind==='founder'||(row.kind==='employee'&&(!row.userId||!await users.exists({_id:row.userId,role:'employee'})));
  send(res,{amount:row.amount,upiId:row.upiId,recipient:row.recipient??row.label,qr,upiUrl,needsReceiptEmail});
});
const historyLimit=7;
type Receipt=Pick<Transfer,'reference'|'amount'|'recordedAt'>&{month:string};
async function recentPayments(employeeId:string):Promise<Receipt[]>{
  const saved=await employeePayoutHistory.findById(employeeId).lean();
  if(saved)return saved.entries;
  // Older accounts have only the company ledger. Match allocation IDs within each month.
  const receipts:Receipt[]=[];
  for(const ledger of [companyPayoutMonths,companyPayoutArchives]){
    const records=await ledger.find({'report.rows.userId':employeeId})
      .select('report.rows.id report.rows.kind report.rows.userId transfers report.transfers').lean();
    for(const record of records){
      const ids=new Set(record.report.rows.filter((row:PayoutReport['rows'][number])=>
        row.kind==='employee'&&row.userId===employeeId).map((row:{id:string})=>row.id));
      for(const transfer of record.transfers??record.report.transfers??[]){
        if(!ids.has(transfer.allocationId))continue;
        const {reference,amount,recordedAt}=transfer;
        receipts.push({month:String(record._id),reference,amount,recordedAt});
      }
    }
  }
  return receipts.sort((a,b)=>b.recordedAt.localeCompare(a.recordedAt)).slice(0,historyLimit);
}

companyPayouts.post('/months/:month/pay/:allocation',async(req,res)=>{
  const month=requestedMonth(req.params.month),allocationId=z.string().uuid().parse(req.params.allocation);
  const {reference,amount,receiptEmail}=z.object({receiptEmail:email.optional(),reference:string(3,100).transform(value=>value.toUpperCase()),amount:z.number().int().positive()}).strict().parse(req.body);
  await requirePayoutMonth(month);
  await transaction(async()=>{
    const locked=await companyPayoutMonths.findById(month);
    ensure(locked&&!locked.pdfUploadId,409,'Open this payout before recording a transfer');
    const row=payableRow(locked.report,allocationId);
    ensure(row.amount===amount,409,'The payout amount changed. Reopen the payout');
    ensure(!locked.transfers.some((item:Transfer)=>item.allocationId===allocationId||item.reference===reference)&&
      !await companyPayoutArchives.exists({'report.transfers.reference':reference}),409,'That payout or transfer reference is already recorded');
    const recordedAt=new Date().toISOString();
    const employee=row.kind==='employee'&&row.userId?
      await users.findOne({_id:row.userId,role:'employee'}).select('email fullName').lean():null;
    if(employee&&row.userId){
      const previous=await recentPayments(row.userId);
      const entries=[{month,reference,amount,recordedAt},...previous].slice(0,historyLimit);
      await employeePayoutHistory.updateOne({_id:row.userId},{$set:{entries}},{upsert:true});
    }
    await companyPayoutMonths.updateOne({_id:month},{$push:{transfers:{allocationId,reference,amount,recordedAt}},$inc:{revision:1}});
    const to=row.kind==='founder'?(receiptEmail??row.receiptEmail):employee?.email??receiptEmail;
    ensure(to,400,'A recipient email is required for the payout receipt');
    const receipt=payoutReceipt({name:employee?.fullName??row.label,role:row.kind==='employee'?'Employee':'Co-founder',
      label:employee?row.label:undefined,amount,reference,month,recordedAt});
    await queueAddressMail(to,'payments',receipt.subject,receipt.mail,'companyPayouts');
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
  await requirePayoutMonth(month,true);
  ensure(!outstanding((await readPayout(month)).report).length,409,'Record all payable transfers before archiving this month');
  ensure(cloudStorageConfigured,503,'Configure Cloudinary on the backend to archive payout PDFs');
  const row=await transaction(async()=>{
    const locked=await lockMonth(month);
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
employeePayout.get('/history',async(req,res)=>send(res,await recentPayments(String(req.account._id))));
employeePayout.get('/',async(req,res)=>{
  const month=requestedMonth(req.query.month),view=await readPayout(month);
  const rows=view.report.rows.filter(row=>row.kind==='employee'&&row.userId===String(req.account._id)).map(row=>({
    id:row.id,label:row.label,amount:row.amount,redirected:row.redirected,
    paid:view.report.transfers.find(transfer=>transfer.allocationId===row.id),
  }));
  const employee=await users.findById(req.account._id).select('employeeUpiId').lean();
  const {payoutDay}=await readCommissionSettings();
  send(res,{month,currentMonth:thisMonth(),payOn:nextPayDate(payoutDay,indiaDate(),month),status:view.status,rows,upiId:employee?.employeeUpiId});
});
employeePayout.patch('/upi',async(req,res)=>{
  const {upiId}=z.object({upiId:upiAddress}).strict().parse(req.body);
  await users.updateOne({_id:req.account._id,role:'employee'},{$set:{employeeUpiId:upiId}});
  send(res,{upiId});
});
