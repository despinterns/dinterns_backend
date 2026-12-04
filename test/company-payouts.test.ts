import assert from 'node:assert/strict';
import {Writable} from 'node:stream';
import {after,before,test} from 'node:test';
import bcrypt from 'bcryptjs';
import ExcelJS from 'exceljs';
import {v2 as cloud,type UploadApiOptions,type UploadApiResponse} from 'cloudinary';
import {PDFDocument} from 'pdf-lib';
import mongoose from 'mongoose';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import supertest from 'supertest';

const origin='http://localhost:5173';
const password='PayoutFixture!123';
Object.assign(process.env,{
  NODE_ENV:'test',FRONTEND_URL:origin,MONGODB_URI:'mongodb://127.0.0.1:27017/dinterns',
  JWT_SECRET:'test-company-payout-access-at-least-32',JWT_REFRESH_SECRET:'test-company-payout-refresh-at-least-32',
  CLOUDINARY_CLOUD_NAME:'test-payout-cloud',CLOUDINARY_API_KEY:'test-key',CLOUDINARY_API_SECRET:'test-secret',
});
const {createApp}=await import('../src/app.js');
const models=await import('../src/models.js');
const {indiaDate,monthBounds,payoutWindow}=await import('../src/company-payout-report.js');
let mongo:MongoMemoryReplSet|undefined;
before(async()=>{
  if(!process.env.TEST_MONGODB_URI)mongo=await MongoMemoryReplSet.create({replSet:{count:1,storageEngine:'wiredTiger'},binary:{version:'7.0.24'}});
  await mongoose.connect(process.env.TEST_MONGODB_URI||mongo!.getUri(),{dbName:'dinterns_company_payout_test_'+Date.now()});
  await Promise.all(models.models.map(model=>model.init()));
});
after(async()=>{
  if(mongoose.connection.readyState===1){await mongoose.connection.dropDatabase();await mongoose.disconnect();}
  await mongo?.stop();
});

test('payouts open on the third of the following month in IST and allow late recording',()=>{
  assert.equal(payoutWindow('2026-11',indiaDate(new Date('2026-11-30T18:29:59Z'))),false);
  assert.equal(payoutWindow('2026-11','2026-12-01'),false);
  assert.equal(payoutWindow('2026-11',indiaDate(new Date('2026-12-02T18:29:59Z'))),false);
  assert.equal(payoutWindow('2026-11',indiaDate(new Date('2026-12-02T18:30:00Z'))),true);
  assert.equal(payoutWindow('2026-11','2026-12-04'),true);
  assert.equal(payoutWindow('2026-11','2026-12-05'),true);
});

test('payout access, staff permissions, allocations and private PDF history work end to end',async t=>{
  const now=new Date();
  const nextMonth=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()+1,3,12));
  const month=indiaDate(new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),15))).slice(0,7);
  t.mock.timers.enable({apis:['Date'],now:nextMonth});
  const app=createApp(),manager=supertest.agent(app),otherAdmin=supertest.agent(app),employee=supertest.agent(app);
  const write=(req:ReturnType<typeof manager.post>)=>req.set('Origin',origin).set('X-DInterns','web');
  const managerUser=await models.users.create({fullName:'First Admin',email:'first@example.com',mobileNumber:'+919810000001',role:'admin',passwordHash:await bcrypt.hash(password,4)});
  const second=await models.users.create({fullName:'Second Admin',email:'second@example.com',mobileNumber:'+919810000002',role:'admin',passwordHash:await bcrypt.hash(password,4)});
  await write(manager.post('/api/auth/login')).send({identifier:managerUser.email,password}).expect(200);
  await write(otherAdmin.post('/api/auth/login')).send({identifier:second.email,password}).expect(200);
  const access='/api/admin/payout-access',base='/api/admin/company-payouts',path=base+'/months/'+month;
  await manager.get(path).expect(403);
  await manager.get(access).expect(200).expect({data:{manager:false,signInAvailable:true}});
  await write(manager.post(access+'/sign-in')).send({password:'incorrect'}).expect(403);
  assert.equal(await models.companyPayoutSettings.countDocuments(),0);
  const signIns=await Promise.all([
    write(manager.post(access+'/sign-in')).send({password}),
    write(manager.post(access+'/sign-in')).send({password}),
  ]);
  assert.deepEqual(signIns.map(result=>result.status).sort(),[200,409]);
  await manager.get(access).expect(200).expect({data:{manager:true,signInAvailable:false}});
  await write(otherAdmin.post(access+'/sign-in')).send({password}).expect(409);
  await otherAdmin.get(path).expect(403);
  const workers='/api/admin/employees';
  const worker=(await write(otherAdmin.post(workers)).send({fullName:'Payout Employee',email:'employee@example.com',
    mobileNumber:'9810000003',password,pages:['overview','applications','payments']}).expect(201)).body.data;
  await write(employee.post('/api/auth/login')).send({identifier:'employee@example.com',password}).expect(200)
    .expect(({body})=>assert.equal(body.data.role,'employee'));
  await employee.get('/api/admin/applications').expect(200);
  await employee.get('/api/admin/dashboard').expect(200).expect(({body})=>{
    assert.equal(body.data.stats.find((card:{id:string})=>card.id==='active-interns').canView,true);
    assert.equal(body.data.stats.find((card:{id:string})=>card.id==='users').canView,false);
  });
  await employee.get('/api/admin/dashboard/active-interns').expect(200);
  await employee.get('/api/admin/dashboard/users').expect(403);
  await employee.get('/api/admin/domain-options').expect(200);
  await employee.get('/api/admin/submissions').expect(403);
  await employee.get('/api/admin/payments').expect(200);
  await write(employee.post('/api/admin/payments/'+worker._id+'/reconcile')).expect(403);
  await employee.get(base+'/settings').expect(403);
  await write(employee.post(access+'/sign-in')).send({password}).expect(403);
  await employee.get(workers).expect(403);
  await write(otherAdmin.patch(workers+'/'+worker._id)).send({pages:['submissions','support','notifications']}).expect(200);
  await employee.get('/api/admin/applications').expect(403);
  await employee.get('/api/admin/submissions').expect(200);
  await employee.get('/api/admin/notification-recipients?q=First').expect(200)
    .expect(({body})=>assert.equal(body.data.items[0].email,'first@example.com'));
  const ticket=await models.tickets.create({userId:managerUser._id,ticketId:'DI-T-EMPLOYEE',subject:'Example issue',status:'Open'});
  const conversation=await models.conversations.create({userId:managerUser._id,ticketId:ticket._id});
  await employee.get('/api/admin/support/tickets/'+ticket._id).expect(200);
  await employee.get('/api/conversations/'+conversation._id+'/messages').expect(200);
  await write(employee.post('/api/admin/support/tickets/'+ticket._id+'/reply')).send({content:'Employee reply',sender:'support'}).expect(201)
    .expect(({body})=>assert.equal(body.data.senderRole,'admin'));
  await write(employee.patch('/api/employee/payout/upi')).send({upiId:'worker@bank'}).expect(200);
  const settings=(await manager.get(base+'/settings').expect(200)).body.data.settings;
  settings.allocations[0].upiId='founder@bank';
  settings.allocations[3].userId=worker._id;
  await write(manager.patch(base+'/settings')).send(settings).expect(200);
  await write(manager.patch(base+'/settings')).send(settings).expect(409);
  const saleDate=new Date(monthBounds(month).start.getTime()+86_400_000);
  const meta={status:'paid',verifiedAt:saleDate,testMode:false};
  const [receipt]=await Promise.all([
    models.payments.create({...meta,amountInPaise:9900,enrollmentId:new mongoose.Types.ObjectId()}),
    models.examPayments.create({...meta,amountInPaise:2900}),
    models.certificateDatePayments.create({...meta,amountInPaise:1900,refundAmount:900,refundedAt:saleDate}),
    models.examPayments.create({...meta,amountInPaise:50000,testMode:true}),
    models.referralRewards.create({paymentId:new mongoose.Types.ObjectId(),earnedAt:saleDate,testMode:false,amountPaise:800}),
    models.coordinatorPayouts.create({month,testMode:false,amountPaise:200,reference:'COORDINATOR-FIXTURE'}),
  ]);
  const previousDate=new Date(monthBounds(month).start.getTime()-86_400_000);
  const previous=await models.payments.create({status:'paid',testMode:false,amountInPaise:9900,verifiedAt:previousDate,
    enrollmentId:new mongoose.Types.ObjectId(),refundedAt:saleDate,refundAmount:500});
  await models.audits.create({action:'payment.refund',targetId:String(previous._id),metadata:{refundAmount:200},createdAt:previousDate});
  const current=indiaDate(nextMonth).slice(0,7);
  await models.examPayments.create({...meta,amountInPaise:2900,verifiedAt:nextMonth});
  await manager.get(base+'/schedule').expect(200).expect({data:{activeMonth:month,currentMonth:current,payOn:current+'-03'}});
  await manager.get(base+'/months/'+current).expect(200).expect(({body})=>{
    assert.equal(body.data.report.gross,2900);
    assert.equal(body.data.activeMonth,month);
    assert.equal(body.data.canPay,false);
  });
  const {report,canPay}=(await manager.get(path).expect(200)).body.data;
  assert.equal(canPay,true);
  assert.deepEqual(report.revenue.map((row:{gross:number})=>row.gross),[9900,2900,1900,0]);
  assert.deepEqual([report.gross,report.refunds,report.tax,report.gst,report.net],[14700,1200,270,2430,10800]);
  assert.equal(report.coordinatorEarned,800);
  assert.equal(report.coordinatorPaid,200);
  assert.equal(report.coordinatorAllocation,800);
  assert.equal(report.distributable,10000);
  assert.equal(report.rows.reduce((sum:number,row:{amount:number})=>sum+row.amount,0),report.distributable);
  assert.equal(report.rows.reduce((sum:number,row:{effectiveBps:number})=>sum+row.effectiveBps,0),10000);
  assert.ok(report.rows[4].redirected>0);
  const employeeReport=(await employee.get('/api/employee/payout?month='+month).expect(200)).body.data;
  assert.equal(employeeReport.rows.length,1);
  assert.equal(employeeReport.rows[0].amount,report.rows[3].amount);
  assert.equal(employeeReport.revenue,undefined);
  const pay=path+'/pay/'+report.rows[3].id;
  const prepared=(await write(manager.post(pay+'/prepare')).expect(200)).body.data;
  assert.ok(prepared.qr.startsWith('data:image/png;base64,'));
  assert.equal(prepared.upiId,'worker@bank');
  const upi=new URL(prepared.upiUrl);
  assert.equal(upi.searchParams.get('pa'),'worker@bank');
  assert.equal(upi.searchParams.get('am'),(prepared.amount/100).toFixed(2));
  await write(manager.post(pay)).send({reference:'100200300',amount:prepared.amount+1}).expect(409);
  await write(manager.post(pay)).send({reference:'100200300',amount:prepared.amount}).expect(200);
  await write(manager.post(pay)).send({reference:'100200300',amount:prepared.amount}).expect(409);
  await write(manager.post(path+'/close')).send({confirmMonth:month}).expect(409);
  const founder=path+'/pay/'+report.rows[0].id;
  const founderPayout=(await write(manager.post(founder+'/prepare')).expect(200)).body.data;
  await write(manager.post(founder)).send({reference:'100200301',amount:founderPayout.amount}).expect(200);
  await write(manager.post(base+'/transfer-manager')).send({adminId:String(second._id)}).expect(200);
  await manager.get(path).expect(403);
  await otherAdmin.get(path).expect(200);
  const realFetch=globalThis.fetch;
  const uploads:string[]=[],stored=new Map<string,Buffer>();
  t.mock.method(cloud.uploader,'upload_stream',(options:UploadApiOptions,callback:(err:null,result:Partial<UploadApiResponse>)=>void)=>{
    const id=options.public_id!;
    assert.match(id,/^dinterns\/payout-reports\//);
    assert.deepEqual([options.resource_type,options.type,options.overwrite],['raw','authenticated',false]);
    uploads.push(id);
    return new Writable({
      write(chunk,_encoding,done){if(!stored.has(id))stored.set(id,Buffer.from(chunk));done();},
      final(done){callback(null,{public_id:id,resource_type:'raw',type:'authenticated'});done();},
    });
  });
  let deliveries=0;
  globalThis.fetch=async(url)=>{
    const target=new URL(String(url));
    assert.equal(target.hostname,'api.cloudinary.com');
    assert.equal(target.pathname,'/v1_1/test-payout-cloud/raw/download');
    assert.equal(target.searchParams.get('type'),'authenticated');
    assert.ok(target.searchParams.get('signature'));
    const bytes=stored.get(target.searchParams.get('public_id')??'');
    assert.ok(bytes);
    deliveries++;
    return new Response(deliveries===1?null:new Uint8Array(bytes),{status:deliveries===1?503:200});
  };
  const binary=(req:ReturnType<typeof manager.get>)=>req.buffer(true).parse((res,done)=>{
    const chunks:Buffer[]=[];
    res.on('data',(part:Buffer)=>chunks.push(part));res.on('end',()=>done(null,Buffer.concat(chunks)));res.on('error',done);
  });
  try{
    await write(otherAdmin.post(path+'/close')).send({confirmMonth:'2020-01'}).expect(400);
    await write(otherAdmin.post(path+'/close')).send({confirmMonth:month}).expect(502);
    assert.ok(await models.companyPayoutMonths.exists({_id:month}));
    assert.equal(await models.companyPayoutArchives.exists({_id:month}),null);
    const archive=await binary(write(otherAdmin.post(path+'/close')).send({confirmMonth:month}))
      .expect('Content-Type',/application\/pdf/).expect(200);
    assert.ok((await PDFDocument.load(archive.body)).getPageCount()>=1);
    const history=base+'/history',pdfPath=history+'/'+month+'/pdf';
    await manager.get(history).expect(403);
    await manager.get(pdfPath).expect(403);
    await employee.get(pdfPath).expect(403);
    await supertest(app).get(pdfPath).expect(401);
    await otherAdmin.get(history).expect(200).expect(({body})=>{
      assert.equal(body.data.items[0].month,month);
      assert.equal(body.data.items[0].pdfAvailable,true);
      assert.equal(body.data.items[0].pdfAssetId,undefined);
    });
    const viewed=await binary(otherAdmin.get(pdfPath+'?view=1')).expect('Content-Disposition',/^inline;/).expect(200);
    assert.deepEqual(viewed.body,archive.body);
    assert.equal(uploads.length,2);
    assert.equal(uploads[0],uploads[1]);
    const exported=await binary(otherAdmin.get(path+'/export')).expect(200);
    const workbook=new ExcelJS.Workbook();
    await workbook.xlsx.load(exported.body);
    assert.equal(workbook.getWorksheet('Revenue')?.getCell('C2').value,99);
    assert.ok(workbook.getWorksheet('Payout allocations'));
    assert.equal(await models.companyPayoutMonths.exists({_id:month}),null);
    assert.ok(await models.companyPayoutArchives.exists({_id:month,pdfAssetId:uploads[0]}));
    assert.ok(await models.payments.exists({_id:receipt._id}));
    const archived=(await otherAdmin.get(path).expect(200)).body.data;
    assert.equal(archived.archivedReserve,report.reserve);
    assert.equal(archived.canPay,false);
    await otherAdmin.get(base+'/schedule').expect(200).expect(({body})=>assert.equal(body.data.activeMonth,current));
    const personal=(await employee.get('/api/employee/payout?month='+month).expect(200)).body.data;
    assert.equal(personal.rows[0].paid.reference,'100200300');
    const legacyMonth='2020-01';
    await models.companyPayoutArchives.create({_id:legacyMonth,closedAt:new Date(),report:{...report,month:legacyMonth}});
    const legacy=history+'/'+legacyMonth+'/pdf';
    await otherAdmin.get(legacy).expect(404);
    await write(manager.post(legacy)).expect(403);
    await write(otherAdmin.post(legacy)).expect(200);
    await write(otherAdmin.post(legacy)).expect(200);
    await otherAdmin.get(legacy).expect('Content-Type',/application\/pdf/).expect(200);
    assert.equal(uploads.length,3);

    let destroys=0;
    t.mock.method(cloud.uploader,'destroy',async(id:string,options:UploadApiOptions)=>{
      assert.equal(id,uploads[0]);
      assert.deepEqual([options.resource_type,options.type,options.invalidate],['raw','authenticated',true]);
      destroys++;
      if(stored.delete(id))throw new Error('Connection closed after deleting the asset');
      return {result:'not found'};
    });
    const deleteBody={confirmMonth:month};
    await write(manager.delete(pdfPath)).send(deleteBody).expect(403);
    await write(employee.delete(pdfPath)).send(deleteBody).expect(403);
    await write(otherAdmin.delete(pdfPath)).send({confirmMonth:legacyMonth}).expect(400);
    assert.equal(destroys,0);
    await write(otherAdmin.delete(pdfPath)).send(deleteBody).expect(502);
    assert.ok(await models.companyPayoutArchives.exists({_id:month,pdfAssetId:uploads[0],pdfDeletePending:true}));
    await otherAdmin.get(pdfPath).expect(404);
    await write(otherAdmin.delete(pdfPath)).send(deleteBody).expect(200).expect({data:{deleted:true}});
    await write(otherAdmin.delete(pdfPath)).send(deleteBody).expect(200);
    await write(otherAdmin.post(pdfPath)).expect(409);
    assert.equal(destroys,2);
    assert.equal(stored.has(uploads[0]),false);
    await otherAdmin.get(history).expect(200).expect(({body})=>assert.deepEqual(body.data.items.map((item:{month:string})=>item.month),[legacyMonth]));
    const afterDelete=await models.companyPayoutArchives.findById(month).lean();
    assert.ok(afterDelete?.pdfDeletedAt);
    assert.equal(afterDelete.pdfAssetId,undefined);
    assert.equal(afterDelete.report.reserve,report.reserve);
    assert.equal(afterDelete.report.transfers.length,2);
    assert.equal(await models.audits.countDocuments({action:'payout.pdf_delete',targetId:month}),1);
    await otherAdmin.get(base+'/schedule').expect(200).expect(({body})=>assert.equal(body.data.activeMonth,current));
  }finally{globalThis.fetch=realFetch;}
  await write(employee.post('/api/auth/change-password')).send({currentPassword:password,password:'DifferentPassword!123'}).expect(200);
  await employee.get('/api/auth/me').expect(401);
});
