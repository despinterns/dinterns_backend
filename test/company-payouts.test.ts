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
  NODE_ENV:'test',RESEND_API_KEY:'test-only',BREVO_API_KEY:'',FRONTEND_URL:origin,MONGODB_URI:'mongodb://127.0.0.1:27017/dinterns',
  JWT_SECRET:'test-company-payout-access-at-least-32',JWT_REFRESH_SECRET:'test-company-payout-refresh-at-least-32',
  CLOUDINARY_CLOUD_NAME:'test-payout-cloud',CLOUDINARY_API_KEY:'test-key',CLOUDINARY_API_SECRET:'test-secret',
});
const {createApp}=await import('../src/app.js');
const models=await import('../src/models.js');
const {indiaDate,monthBounds,nextPayDate}=await import('../src/company-payout-report.js');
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

test('configured IST day, shorter months, missed payouts and current sales month',()=>{
  assert.equal(nextPayDate(3,indiaDate(new Date('2026-12-02T18:29:59Z'))),'2026-12-03');
  assert.equal(nextPayDate(3,indiaDate(new Date('2026-12-02T18:30:00Z'))),'2026-12-03');
  assert.equal(nextPayDate(3,'2026-12-04','2026-11'),'2027-01-03');
  assert.equal(nextPayDate(3,'2026-12-03','2026-12'),'2027-01-03');
  assert.equal(nextPayDate(31,'2027-02-28'),'2027-02-28');
  assert.equal(nextPayDate(31,'2028-02-01'),'2028-02-29');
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
  await employee.get('/api/employee/card').expect(200).expect(({body})=>assert.ok(body.data.qr.startsWith('data:image/png;base64,')));
  const cardPath='/api/admin/users/'+worker._id+'/card';
  const staffCard=(await manager.get(cardPath).expect(200)).body.data;
  assert.equal(staffCard.code,'DI-EMP-'+worker._id.slice(-10).toUpperCase());
  assert.equal(staffCard.qr,(await employee.get('/api/employee/card')).body.data.qr);
  assert.equal(staffCard.user.email,'employee@example.com');
  assert.deepEqual((await employee.get('/api/account/card').expect(200)).body.data,staffCard);
  const adminCard=(await manager.get('/api/account/card').expect(200)).body.data;
  assert.equal(adminCard.kind,'Admin');
  const verified=(await manager.get('/api'+new URL(adminCard.url).pathname).expect(200)).body.data;
  assert.equal(verified.status,'admin');
  assert.equal(verified.code,adminCard.code);
  assert.equal(verified.email,undefined);
  const staffUrl=(await employee.get('/api/employee/card')).body.data.url;
  const staffCheck='/api'+new URL(staffUrl).pathname;
  assert.equal((await supertest(app).get(staffCheck).expect(200)).body.data.status,'employee');
  await employee.get(cardPath).expect(403);
  await manager.get('/api/admin/users/'+second._id+'/card').expect(404);
  const learner=await models.users.create({fullName:'Test Student',email:'idstudent@example.com',mobileNumber:'+919810000099',
    role:'student',studentDetails:{college:'ABC College'},passwordHash:await bcrypt.hash(password,4)});
  const studentCard=(await manager.get('/api/admin/users/'+learner._id+'/card').expect(200)).body.data;
  assert.equal(studentCard.kind,'Student');
  assert.equal(studentCard.college,'ABC College');
  assert.deepEqual(Object.keys(studentCard.user).sort(),['createdAt','fullName']);
  assert.match(studentCard.code,/^DI-[A-F0-9]{16}$/);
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
  const dayPath='/api/admin/coordinator-commission';
  const changeDay=(payoutDay:number)=>write(otherAdmin.patch(dayPath)).send({payoutDay,rows:[]}).expect(200);
  await write(employee.patch(dayPath)).send({payoutDay:3,rows:[]}).expect(403);
  await changeDay(4);
  await manager.get(path).expect(200).expect(({body})=>assert.equal(body.data.canPay,false));
  await write(manager.post(path+'/pay/'+settings.allocations[3].id+'/prepare')).expect(409);
  await changeDay(3);
  await manager.get(base+'/schedule').expect(200).expect({data:{activeMonth:month,currentMonth:current,payoutDay:3,payOn:current+'-03'}});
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
  const staffHistory='/api/employee/payout/history';
  await employee.get(staffHistory).expect(200).expect(({body})=>assert.deepEqual(body.data,[]));
  const old=Array.from({length:7},(_,i)=>({month:'2020-0'+(7-i),reference:'old'+i,amount:500,recordedAt:new Date(2020,6-i,5).toISOString()}));
  await models.employeePayoutHistory.create({_id:worker._id,entries:old});
  const pay=path+'/pay/'+report.rows[3].id;
  const prepared=(await write(manager.post(pay+'/prepare')).expect(200)).body.data;
  await changeDay(4);
  await write(manager.post(pay)).send({reference:'CLOSED',amount:prepared.amount}).expect(409);
  await changeDay(3);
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
  await write(manager.post(founder)).send({reference:'100200301',amount:founderPayout.amount}).expect(400);
  await write(manager.post(founder)).send({reference:'100200301',amount:founderPayout.amount,receiptEmail:'founder@example.com'}).expect(200);
  const queued=await models.emailOutbox.find({category:'companyPayouts'}).lean();
  assert.equal(queued.length,2);
  const {paymentAmount,sendMail}=await import('../src/email.js');
  const {deliverNextPayoutEmail}=await import('../src/payout-email.js');
  const sent:{to:string[];from:string;html:string;text:string}[]=[];
  const originalFetch=globalThis.fetch;
  try{
    globalThis.fetch=async(_url,init)=>{
      sent.push(JSON.parse(String(init?.body)));
      return new Response('{}',{status:200});
    };
    for(const row of queued){
      assert.equal(row.status,'pending');
      assert.equal(row.sender,'payments');
      await sendMail({to:row.to,subject:row.subject,sender:'payments',mail:row.mail},String(row._id),'resend');
    }
    await models.coordinatorPayouts.updateOne({reference:'COORDINATOR-FIXTURE'},{$set:{
      emailTo:'coord@example.com',recipientName:'Test Coordinator',emailStatus:'pending',emailAttempts:0,emailNextAt:new Date()
    }});
    await deliverNextPayoutEmail();
    await deliverNextPayoutEmail();
    assert.equal(sent.length,3);
    for(const [address,role,ref,amount] of [
      ['employee@example.com','Employee','100200300',prepared.amount],
      ['founder@example.com','Co-founder','100200301',founderPayout.amount],
      ['coord@example.com','College Coordinator','COORDINATOR-FIXTURE',200],
    ] as const){
      const message=sent.find(item=>item.to[0]===address)!;
      assert.ok(message.from.includes('payments@dinterns.online'));
      for(const text of [message.html,message.text]){
        for(const part of [role,ref,paymentAmount(amount),'IST','Transaction ID'])assert.ok(text.includes(part),part);
        assert.ok(!text.includes('@bank'));
      }
    }
  }finally{globalThis.fetch=originalFetch;}
  const saved=await models.employeePayoutHistory.findById(worker._id).lean();
  assert.equal(saved!.entries.length,7);
  assert.deepEqual(saved!.entries.slice(1),old.slice(0,6));
  await employee.get(staffHistory).expect(200).expect(({body})=>{
    assert.deepEqual(body.data,saved!.entries);
    assert.equal(body.data[0].reference,'100200300');
    assert.equal(body.data[0].amount,prepared.amount);
  });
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
    await models.employeePayoutHistory.deleteOne({_id:worker._id});
    await employee.get(staffHistory).expect(200).expect(({body})=>{
      assert.equal(body.data.length,1);
      assert.equal(body.data[0].reference,'100200300');
    });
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
  const member=workers+'/'+worker._id, tasks=member+'/tasks';
  const task=(await write(manager.post(tasks)).send({title:'Check reports',brief:'Review sales',due:'2099-01-01',priority:'High'}).expect(201)).body.data.id;
  const own='/api/employee/tasks/'+task;
  await employee.get('/api/employee/tasks').expect(200).expect(({body})=>assert.equal(body.data[0]._id,task));
  await write(employee.patch(own)).send({status:'Submitted',submission:'done'}).expect(409);
  await write(employee.patch(own)).send({status:'In progress'}).expect(200);
  await write(employee.patch(own)).send({status:'Submitted',submission:'done'}).expect(200);
  await write(employee.patch(tasks+'/'+task)).send({status:'Completed'}).expect(403);
  await write(manager.patch(tasks+'/'+task)).send({status:'Completed'}).expect(200);
  await write(employee.post('/api/auth/change-password')).send({currentPassword:password,password:'DifferentPassword!123'}).expect(200);
  await employee.get('/api/auth/me').expect(401);
  const login=(password:string)=>write(employee.post('/api/auth/login')).send({identifier:'employee@example.com',password});
  await login('DifferentPassword!123').expect(200);
  await write(employee.post(member+'/reset-password')).send({password}).expect(403);
  await write(employee.delete(member)).expect(403);
  await write(manager.delete(workers+'/'+second._id)).expect(404);
  await write(manager.post(workers+'/'+second._id+'/reset-password')).send({password}).expect(404);
  await write(manager.post(member+'/reset-password')).send({password}).expect(200);
  await employee.get('/api/auth/me').expect(401);
  await login('DifferentPassword!123').expect(401);
  await login(password).expect(200);
  await models.employeePayoutHistory.create({_id:worker._id,entries:old});
  await write(manager.delete(member)).expect(200);
  await supertest(app).get(staffCheck).expect(200).expect({data:{status:'unavailable'}});
  assert.equal(await models.users.exists({_id:worker._id}),null);
  assert.equal(await models.employeeTasks.countDocuments({employeeId:worker._id}),0);
  assert.equal(await models.employeePayoutHistory.findById(worker._id),null);
  assert.equal(await models.companyPayoutSettings.exists({'allocations.userId':worker._id}),null);
  await employee.get('/api/auth/me').expect(401);
  await login(password).expect(401);
  await write(manager.patch('/api/admin/users/'+worker._id+'/status')).send({accountStatus:'active'}).expect(404);
  await manager.get(workers).expect(200).expect(({body})=>assert.equal(body.data.length,0));
  const input={fullName:'New Employee',email:'employee@example.com',mobileNumber:'9810000003',password,pages:[]};
  const fresh=(await write(manager.post(workers)).send(input).expect(201)).body.data;
  assert.notEqual(fresh._id,worker._id);
  await write(manager.post(workers)).send(input).expect(409);
  await models.users.updateOne({_id:fresh._id},{$set:{accountStatus:'suspended'}});
  const {cleanRemovedEmployees}=await import('../src/account-deletion.js');
  await cleanRemovedEmployees();
  assert.ok(await models.users.exists({_id:fresh._id}));
  await models.users.updateOne({_id:fresh._id},{$set:{employeeRemovedAt:new Date()}});
  await cleanRemovedEmployees();
  assert.equal(await models.users.exists({_id:fresh._id}),null);
  const replacement=(await write(manager.post(workers)).send(input).expect(201)).body.data;
  await write(manager.delete('/api/admin/users/'+replacement._id)).send({confirmEmail:input.email}).expect(200);
  assert.equal(await models.users.exists({_id:replacement._id}),null);
});
