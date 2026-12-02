import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import bcrypt from 'bcryptjs';
import ExcelJS from 'exceljs';
import mongoose from 'mongoose';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import supertest from 'supertest';

const origin='http://localhost:5173';
const password='PayoutFixture!123';
Object.assign(process.env,{
  NODE_ENV:'test',FRONTEND_URL:origin,MONGODB_URI:'mongodb://127.0.0.1:27017/dinterns',
  JWT_SECRET:'test-settlements-access-at-least-32',JWT_REFRESH_SECRET:'test-settlements-refresh-at-least-32',
  PAYU_ENV:'live',PAYU_MERCHANT_KEY:'settlement-test-key',PAYU_MERCHANT_SALT:'settlement-test-salt',
});
const {createApp}=await import('../src/app.js');
const models=await import('../src/models.js');
const {payoutDefaults}=await import('../src/company-payout-report.js');
let mongo:MongoMemoryReplSet|undefined;
before(async()=>{
  if(!process.env.TEST_MONGODB_URI)mongo=await MongoMemoryReplSet.create({replSet:{count:1,storageEngine:'wiredTiger'},binary:{version:'7.0.24'}});
  await mongoose.connect(process.env.TEST_MONGODB_URI||mongo!.getUri(),{dbName:'dinterns_payu_settlement_test_'+Date.now()});
  await Promise.all(models.models.map(model=>model.init()));
});
after(async()=>{
  if(mongoose.connection.readyState===1){await mongoose.connection.dropDatabase();await mongoose.disconnect();}
  await mongo?.stop();
});

test('payouts reconcile mixed-month settlements once, lock expenses, and carry later settlements forward',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-02-04T08:00:00Z')});
  const manager=await models.users.create({fullName:'Manager',email:'manager@example.com',role:'admin',passwordHash:await bcrypt.hash(password,4)});
  const allocation=payoutDefaults.allocations[0];
  await models.companyPayoutSettings.create({_id:'main',managerId:manager._id,...payoutDefaults,
    allocations:payoutDefaults.allocations.map(row=>row.id===allocation.id?{...row,upiId:'founder@bank'}:row),revision:0});
  for(const [id,date] of [['1','2026-01-31'],['2','2026-02-01'],['3','2026-01-30']]){
    await models.examPayments.create({gatewayPaymentId:'payu:'+id,gatewayOrderId:'order'+id,
      amountInPaise:10000,status:'paid',verifiedAt:new Date(date+'T10:00:00Z'),testMode:false});
  }
  const capture=(id:string,net:string)=>({action:'capture',payuId:id,merchantTransactionId:'order'+id,transactionAmount:'100.00',merchantNetAmount:net});
  const batches=[
    {settlementId:'batch-1',utrNumber:'utr-1',settlementCompletedDate:'2026-02-03 09:00:00',settlementAmount:'190.00',
      transaction:[capture('1','98.00'),capture('2','98.00'),{action:'ADJ_debit'}]},
    {settlementId:'batch-2',utrNumber:'utr-2',settlementCompletedDate:'2026-02-05 09:00:00',settlementAmount:'97.00',
      transaction:[capture('3','97.00')]},
    {settlementId:'unmatched',utrNumber:'utr-unmatched',settlementCompletedDate:'2026-02-02 09:00:00',settlementAmount:'98.00',
      transaction:[capture('unknown','98.00')]},
  ];
  const originalFetch=globalThis.fetch;
  let failSync=false;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input));
    if(url.hostname!=='info.payu.in')return originalFetch(input,init);
    if(failSync)return new Response('',{status:503});
    const from=url.searchParams.get('dateFrom')!,to=url.searchParams.get('dateTo')!;
    assert.ok(Date.parse(to)-Date.parse(from)<=2*86_400_000);
    const data=batches.filter(row=>row.settlementCompletedDate.slice(0,10)>=from&&row.settlementCompletedDate.slice(0,10)<=to);
    return Response.json({status:0,result:{totalCount:data.length,data}});
  };
  try{
    const agent=supertest.agent(createApp());
    const write=(method:'post'|'patch',path:string)=>agent[method](path).set('Origin',origin).set('X-DInterns','web');
    await write('post','/api/auth/login').send({identifier:manager.email,password}).expect(200);
    const base='/api/admin/company-payouts/months/';
    const jan=base+'2026-01';
    const prepare=jan+'/pay/'+allocation.id+'/prepare';
    await write('post',prepare).send({}).expect(409);
    failSync=true;
    await write('post',jan+'/sync-settlements').send({}).expect(502);
    failSync=false;
    await write('post',jan+'/sync-settlements').send({}).expect(200);
    await write('post',jan+'/sync-settlements').send({}).expect(200);
    assert.equal(await models.payuSettlements.countDocuments(),2);
    const expense={date:'2026-01-31',category:'Hosting',note:'January hosting',amount:1000};
    await write('post',jan+'/expenses').send(expense).expect(201);
    let view=(await agent.get(jan).expect(200)).body.data;
    assert.equal(view.report.settlement.received,9200);
    assert.equal(view.report.settlement.pendingGross,10000);
    assert.equal(view.unmatchedSettlements,1);
    assert.equal(view.report.distributable,8200);
    const expensePath=jan+'/expenses/'+view.report.expenses[0].id;
    await write('patch',expensePath).send({...expense,amount:1200,revision:0}).expect(200);
    await write('patch',expensePath).send({...expense,revision:0}).expect(409);
    await write('post',prepare).send({}).expect(200);
    await write('post',jan+'/expenses').send(expense).expect(409);
    view=(await agent.get(jan).expect(200)).body.data;
    assert.equal(view.report.distributable,8000);
    assert.equal(view.report.settlement.entries.length,1);
    assert.equal(view.status,'locked');
    const exported=await agent.get(jan+'/export').buffer(true).parse((response,done)=>{
      const chunks:Buffer[]=[];
      response.on('data',(chunk:Buffer)=>chunks.push(chunk));
      response.on('end',()=>done(null,Buffer.concat(chunks)));
    }).expect(200);
    const workbook=new ExcelJS.Workbook();
    await workbook.xlsx.load(exported.body);
    assert.equal(workbook.getWorksheet('Company expenses')?.getCell('D2').value,12);
    assert.equal(workbook.getWorksheet('Bank settlements')?.getCell('E2').value,92);
    await models.companyPayoutArchives.create({_id:'2026-01',report:view.report,closedAt:new Date()});
    await models.companyPayoutMonths.deleteOne({_id:'2026-01'});
    t.mock.timers.setTime(new Date('2026-03-04T08:00:00Z').getTime());
    await write('post','/api/auth/login').send({identifier:manager.email,password}).expect(200);
    const feb=base+'2026-02';
    await write('post',feb+'/sync-settlements').send({}).expect(200);
    const next=(await agent.get(feb).expect(200)).body.data.report;
    assert.equal(next.settlement.received,9800);
    assert.equal(next.settlement.carryForward,9700);
    assert.equal(next.distributable,19500);
    assert.equal((await agent.get(jan).expect(200)).body.data.report.distributable,8000);
  }finally{
    globalThis.fetch=originalFetch;
  }
});
