import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {createHash} from 'node:crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import supertest from 'supertest';

const origin='http://localhost:5173';
const merchantKey='fixturePayuMerchant',merchantSalt='fixtureSaltForPaymentHash';
Object.assign(process.env,{
  NODE_ENV:'test',FRONTEND_URL:origin,PUBLIC_SITE_URL:'https://dinterns.online',
  MONGODB_URI:'mongodb://127.0.0.1:27017/dinterns',JWT_SECRET:'payu-fixture-access-secret-at-least-32',
  JWT_REFRESH_SECRET:'payu-fixture-refresh-secret-at-least-32',
  PAYU_ENV:'test',PAYU_MERCHANT_KEY:merchantKey,PAYU_MERCHANT_SALT:merchantSalt,PAYU_CALLBACK_BASE_URL:'https://api.example.com',
  RAZORPAY_KEY_ID:'',RAZORPAY_KEY_SECRET:'',RAZORPAY_WEBHOOK_SECRET:'',
  RESEND_API_KEY:'',RESEND_INBOUND_API_KEY:'',RESEND_WEBHOOK_SECRET:'',
  PORTFOLIO_ENABLED:'true',
});
const {createApp}=await import('../src/app.js');
const models=await import('../src/models.js');
const {stages,internshipTerm}=await import('../src/workflow.js');
const {payuCheckout}=await import('../src/payu.js');
const {config}=await import('../src/config.js');
const {labStorage}=await import('../src/lab-storage.js');
const {initialLabs}=await import('../src/lab-curriculum.js');
const app=createApp(),api=supertest(app),student=supertest.agent(app);
const write=(path:string)=>student.post(path).set('Origin',origin).set('X-DInterns','web');
const postForm=(path:string,fields:Record<string,string>)=>api.post(path).type('form').send(fields);
const webhook='/api/payments/payu/webhook',returnPath='/api/payments/payu/return';
const sha=(parts:string[])=>createHash('sha512').update(parts.join('|')).digest('hex');
type Fields=Record<string,string>;
type Result={txnid:string;mihpayid:string;amt:string;status:string;unmappedstatus:string};
const results=new Map<string,Result>();
const refunds=new Map<string,Record<string,{mihpayid:string;amt:string;status:string;action:string}>>();
const realFetch=globalThis.fetch;
let replset:MongoMemoryReplSet|undefined;
let labsReplset:MongoMemoryReplSet|undefined;
let userId:mongoose.Types.ObjectId;

before(async()=>{
  if(!process.env.TEST_MONGODB_URI)replset=await MongoMemoryReplSet.create({replSet:{count:1,storageEngine:'wiredTiger'},binary:{version:'7.0.24'}});
  await mongoose.connect(process.env.TEST_MONGODB_URI||replset!.getUri(),{dbName:'dinterns_payu_test_'+Date.now()});
  await Promise.all(models.models.map(model=>model.init()));
  const password='HostedCheckout!123';
  const user=await models.users.create({
    fullName:'Maya Kumar',email:'payu-student@example.com',mobileNumber:'+919812345600',
    passwordHash:await bcrypt.hash(password,4),emailVerified:true,
  });
  userId=user._id;
  await write('/api/auth/login').send({identifier:user.email,password}).expect(200);
  globalThis.fetch=async(input,options)=>{
    assert.equal(String(input),'https://test.payu.in/merchant/postservice.php?form=2');
    assert.equal(options?.method,'POST');
    const body=options?.body;
    assert.ok(body instanceof URLSearchParams);
    const reference=body.get('var1')!,command=body.get('command')!;
    assert.equal(body.get('key'),merchantKey);
    assert.equal(body.get('hash'),sha([merchantKey,command,reference,merchantSalt]));
    if(command==='check_action_status'){
      assert.equal(body.get('var2'),'payuid');
      return Response.json({status:1,transaction_details:{[reference]:refunds.get(reference)??{}}});
    }
    assert.equal(command,'verify_payment');
    const detail=results.get(reference);
    return Response.json({
      status:detail?1:0,
      transaction_details:{[reference]:detail??{mihpayid:'Not Found',status:'Not Found'}},
    });
  };
});

after(async()=>{
  globalThis.fetch=realFetch;
  if(mongoose.connection.readyState===1){
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
  await replset?.stop();
  await labsReplset?.stop();
});

function callback(fields:Fields,status='success'){
  const {key,txnid,amount,productinfo,firstname,email}=fields;
  const hash=sha([merchantSalt,status,...Array<string>(10).fill(''),email,firstname,productinfo,amount,txnid,key]);
  return {key,txnid,amount,productinfo,firstname,email,status,hash};
}

function verifyFields(data:{provider:string;orderId:string;checkout:{action:string;fields:Fields}},amount:string){
  assert.equal(data.provider,'payu');
  assert.equal(data.checkout.action,'https://test.payu.in/_payment');
  const fields=data.checkout.fields;
  assert.equal(fields.txnid,data.orderId);
  assert.equal(fields.amount,amount);
  assert.equal(fields.phone,'9812345600');
  assert.equal(fields.surl,'https://api.example.com'+returnPath);
  assert.equal(fields.furl,fields.surl);
  assert.equal(fields.hash,sha([merchantKey,fields.txnid,amount,fields.productinfo,fields.firstname,fields.email,...Array<string>(10).fill(''),merchantSalt]));
  assert.ok(!JSON.stringify(data).includes(merchantSalt));
  return fields;
}

function providerResult(fields:Fields,payId:string,unmappedstatus='captured',amt=fields.amount){
  results.set(fields.txnid,{txnid:fields.txnid,mihpayid:payId,amt,status:unmappedstatus==='captured'?'success':'failure',unmappedstatus});
}

test('₹39 portfolio PayU checkout verifies capture once, appears in Admin and revokes fully refunded access',async()=>{
  const profile=(await write('/api/student/portfolio/activate').expect(201)).body.data.profile;
  const order=(await write('/api/payments/portfolio/order').send({amountInPaise:1}).expect(200)).body.data;
  const fields=verifyFields(order,'39.00');
  assert.equal((await write('/api/payments/portfolio/order').expect(200)).body.data._id,order._id);
  assert.equal((await student.get('/api/student/portfolio').expect(200)).body.data.profile.state.tier,'free');
  await postForm(webhook,{...callback(fields),hash:'a'.repeat(128)}).expect(400);
  providerResult(fields,'7510390','captured','0.01');
  await postForm(webhook,callback(fields)).expect(409);
  providerResult(fields,'7510390');
  await Promise.all([
    postForm(webhook,callback(fields)).expect(200),
    postForm(returnPath,callback(fields)).expect(303)
      .expect('Location',origin+'/student/portfolio?paymentReturn=payu&paymentId='+order._id),
  ]);
  const unlocked=(await student.get('/api/student/portfolio').expect(200)).body.data.profile;
  assert.equal(unlocked.state.tier,'paid');
  assert.equal(unlocked.revision,profile.revision+1);
  assert.equal(new Date(unlocked.state.deadline).getUTCFullYear(),new Date().getUTCFullYear()+3);
  await write('/api/payments/portfolio/order').expect(409);
  const admin=supertest.agent(app),password='AdminCheckout!123';
  const user=await models.users.create({role:'admin',fullName:'Payments Admin',email:'portfolio-admin@example.com',
    mobileNumber:'+919812345639',passwordHash:await bcrypt.hash(password,4)});
  await admin.post('/api/auth/login').set('Origin',origin).set('X-DInterns','web').send({identifier:user.email,password}).expect(200);
  await student.get('/api/admin/portfolios').expect(403);
  const records=(await admin.get('/api/admin/portfolios?status=active').expect(200)).body.data;
  assert.equal(records.counts.active,1);
  assert.equal(records.items[0].slug,profile.slug);
  assert.equal(records.items[0].payment._id,order._id);
  const list=(await admin.get('/api/admin/payments?kind=portfolio&paymentMode=test').expect(200)).body.data;
  assert.equal(list.items[0]._id,order._id);
  assert.equal(list.items[0].amountInPaise,3900);
  assert.equal((await admin.get('/api/admin/payments/'+order._id).expect(200)).body.data.kind,'portfolio');
  const saved=(await student.patch('/api/student/portfolio').set('Origin',origin).set('X-DInterns','web')
    .send({revision:unlocked.revision,content:{...unlocked.content,name:'Maya Portfolio'}}).expect(200)).body.data.profile;
  await write('/api/student/portfolio/visibility').send({revision:saved.revision,published:true}).expect(200);
  const publicPath='/api/portfolios/'+profile.slug;
  const visibility='/api/admin/portfolios/visibility';
  const toggle=(visible:boolean)=>admin.patch(visibility).set('Origin',origin).set('X-DInterns','web').send({visible});
  await student.patch(visibility).set('Origin',origin).set('X-DInterns','web').send({visible:false}).expect(403);
  await api.get(publicPath).expect(200);
  await toggle(false).expect(200);
  assert.equal((await api.get('/api/settings/public').expect(200)).body.data.portfolioEnabled,false);
  for(const suffix of ['', '/credentials','/pdf','/assets/resume'])await api.get(publicPath+suffix).expect(404);
  await student.get('/api/student/portfolio').expect(404);
  await write('/api/payments/portfolio/order').expect(404);
  await write('/api/payments/portfolio/'+order._id+'/reconcile').expect(200);
  await admin.get('/api/admin/portfolios').expect(200);
  await toggle(true).expect(200);
  assert.equal((await api.get('/api/settings/public').expect(200)).body.data.portfolioEnabled,true);
  assert.equal((await api.get(publicPath).expect(200)).body.data.name,'Maya Portfolio');
  await api.get(publicPath+'/pdf').expect(200);
  const refund={action:'refund',merchantTxnId:fields.txnid,key:merchantKey,mihpayid:'7510390',status:'success'};
  refunds.set('7510390',{partial:{mihpayid:'7510390',amt:'9.00',status:'success',action:'refund'}});
  await api.post(webhook).send(refund).expect(200);
  assert.equal((await models.portfolioPayments.findById(order._id))?.refundAmount,900);
  assert.equal((await student.get('/api/student/portfolio').expect(200)).body.data.profile.state.tier,'paid');
  refunds.set('7510390',{full:{mihpayid:'7510390',amt:'39.00',status:'success',action:'refund'}});
  await api.post(webhook).send(refund).expect(200);
  await postForm(webhook,callback(fields)).expect(200);
  assert.equal((await student.get('/api/student/portfolio').expect(200)).body.data.profile.state.tier,'free');
  const replacement=(await write('/api/payments/portfolio/order').expect(200)).body.data;
  providerResult(replacement.checkout.fields,'7510391');
  await postForm(webhook,callback(replacement.checkout.fields)).expect(200);
  await models.portfolios.updateOne({userId},{$set:{paidUntil:new Date(Date.now()-1000)}});
  assert.equal((await admin.get('/api/admin/portfolios?status=expired').expect(200)).body.data.items[0].status,'expired');
  const renewal=(await write('/api/payments/portfolio/order').expect(200)).body.data;
  assert.notEqual(renewal._id,replacement._id);
  await models.users.updateOne({_id:userId},{$set:{role:'coordinator'}});
  await write('/api/payments/portfolio/order').expect(409);
  await models.users.updateOne({_id:userId},{$set:{role:'student'}});
});

test('PayU Senior checkout unlocks the lab, credits the configured referral once and reverses a full refund',async()=>{
  const coordinatorId=new mongoose.Types.ObjectId();
  await models.coordinatorApplications.create({userId:coordinatorId,collegeKey:'lab-referral-fixture',status:'approved'});
  await models.referrals.create({coordinatorId,userId,revision:0});
  await models.settings.updateOne({key:'main'},{$set:{coordinatorCommission:{payoutDay:1,rows:[
    {product:'virtual-lab',label:'Virtual Lab Senior Access',originalPaise:4900,taxPercent:20,commissionPercent:15},
  ]}}},{upsert:true});
  if(!replset)labsReplset=await MongoMemoryReplSet.create({replSet:{count:1},binary:{version:'7.0.24'}});
  config.MONGODB_URI2=(replset??labsReplset)!.getUri();
  const {students}=await labStorage();
  const labAttemptId=new mongoose.Types.ObjectId();
  const definition=initialLabs[2];
  await students.create({_id:userId,revision:1,active:{_id:labAttemptId,definition,accepted:true,level:2,finished:false,draft:definition.tasks[2].starter,submissions:{}}});
  const order=(await write('/api/payments/virtual-lab/order').send({labAttemptId}).expect(200)).body.data;
  const fields=verifyFields(order,'49.00');
  assert.match(fields.productinfo,/Virtual Lab/);
  assert.equal((await student.get('/api/student/virtual-labs').expect(200)).body.data.active.locked,true);
  assert.equal(await models.referralRewards.countDocuments({paymentId:order._id}),0);
  providerResult(fields,'6200990');
  const response=await postForm(returnPath,callback(fields)).expect(303);
  assert.equal(new URL(response.headers.location).pathname,'/student/virtual-labs');
  assert.equal(new URL(response.headers.location).searchParams.get('paymentId'),order._id);
  await postForm(webhook,callback(fields)).expect(200);
  assert.equal((await student.get('/api/student/virtual-labs').expect(200)).body.data.active.locked,false);
  const rewards=await models.referralRewards.find({paymentId:order._id}).lean();
  assert.equal(rewards.length,1);
  assert.equal(String(rewards[0].coordinatorId),String(coordinatorId));
  assert.equal(rewards[0].product,'virtual-lab');
  assert.equal(rewards[0].amountPaise,588);
  assert.equal(rewards[0].testMode,true);
  assert.equal(rewards[0].active,true);
  refunds.set('6200990',{labRefund:{mihpayid:'6200990',amt:'49.00',status:'success',action:'refund'}});
  const refund={action:'refund',merchantTxnId:fields.txnid,key:merchantKey,mihpayid:'6200990',status:'success',amt:'49.00'};
  await api.post(webhook).send(refund).expect(200);
  await api.post(webhook).send(refund).expect(200);
  assert.equal((await models.labPayments.findById(order._id))?.status,'refunded');
  assert.ok(await models.referralRewards.exists({_id:rewards[0]._id,active:false,reversedAt:{$type:'date'}}));
});

async function enrollment(code:string){
  const row=await models.enrollments.create({
    userId,studentInternshipId:code,domainName:'Python',applicationDetails:{fullName:'Maya Kumar'},
    internshipStatus:stages.payment,submissionStatus:'approved',certificatePaymentStatus:'unpaid',...internshipTerm(new Date()),
  });
  const project=await models.submissions.create({enrollmentId:row._id,userId,certificateName:'Maya Kumar',status:'approved',submissionVersion:1,performance:'Good'});
  await models.enrollments.updateOne({_id:row._id},{$set:{latestSubmissionId:project._id}});
  return row;
}

test('internship payment requires a valid callback and matching captured amount, and handles duplicate returns and refunds',async()=>{
  const row=await enrollment('DI/PY/000001');
  const {body:{data}}=await write('/api/payments/create-order').send({enrollmentId:String(row._id)}).expect(200);
  const fields=verifyFields(data,'99.00');
  await postForm(webhook,{...callback(fields),hash:'0'.repeat(128)}).expect(400);
  assert.equal((await models.payments.findById(data._id))?.status,'created');
  providerResult(fields,'1001','captured','1.00');
  await postForm(webhook,callback(fields)).expect(409);
  assert.equal((await models.payments.findById(data._id))?.status,'created');
  providerResult(fields,'1001');
  await postForm(returnPath,callback(fields)).expect(303)
    .expect('Location',origin+'/student/internships/'+row._id+'?paymentReturn=payu&paymentId='+data._id);
  await postForm(webhook,callback(fields)).expect(200);
  assert.equal((await models.payments.findById(data._id))?.status,'paid');
  assert.equal((await models.enrollments.findById(row._id))?.internshipStatus,stages.review);
  assert.equal(await models.certificates.countDocuments({enrollmentId:row._id,status:'issued'}),1);
  assert.equal(await models.paymentEvents.countDocuments({paymentId:data._id}),1);
  const refund={action:'refund',merchantTxnId:fields.txnid,key:merchantKey,mihpayid:'1001',status:'success',amt:'9999.00'};
  await api.post(webhook).send(refund).expect(200);
  assert.equal((await models.payments.findById(data._id))?.status,'paid');
  refunds.set('1001',{ref1:{mihpayid:'1001',amt:'99.00',status:'success',action:'refund'}});
  await api.post(webhook).send(refund).expect(200);
  assert.equal((await models.payments.findById(data._id))?.status,'refunded');
  assert.ok(await models.certificates.exists({enrollmentId:row._id,status:'revoked'}));
});

test('the ₹129 internship plan issues one private Virtual Lab promo and revokes it after a full refund',async()=>{
  const row=await enrollment('DI/PY/000019');
  const plan={enrollmentId:String(row._id),plan:'certificate-lab'};
  await write('/api/payments/create-order').send({...plan,promoCode:'PROMO99'}).expect(400);
  const order=(await write('/api/payments/create-order').send(plan).expect(200)).body.data;
  const fields=verifyFields(order,'129.00');
  assert.equal(order.plan,'certificate-lab');
  assert.equal(await models.promos.countDocuments({bundlePaymentId:order._id}),0);
  await write('/api/payments/create-order').send({...plan,plan:'certificate'}).expect(409);
  providerResult(fields,'6200190');
  await postForm(webhook,callback(fields)).expect(200);
  await postForm(webhook,callback(fields)).expect(200);
  assert.equal(await models.promos.countDocuments({bundlePaymentId:order._id}),1);
  const checkout=await models.payments.findById(order._id).orFail();
  const code=checkout.labPromoCode;
  assert.match(code,/^[A-Z0-9]{7}$/);
  const promo=await models.promos.findOne({code}).orFail();
  assert.equal(promo.maxUsers,1);
  assert.equal(promo.percent,100);
  assert.deepEqual(promo.userIds.map(String),[String(userId)]);
  assert.equal((await student.get('/api/student/enrollments/'+row._id).expect(200)).body.data.labPromo.code,code);

  const {students}=await labStorage();
  const definition=initialLabs.find(lab=>lab.slug==='ui-ux-design')!;
  async function eligibleLab(owner:mongoose.Types.ObjectId){
    const _id=new mongoose.Types.ObjectId();
    await students.updateOne({_id:owner},{$set:{active:{_id,definition,accepted:true,level:2,finished:false,draft:definition.tasks[2].starter,submissions:{}}},$inc:{revision:1}},{upsert:true});
    return _id;
  }
  const attempt=await eligibleLab(userId);
  const other=supertest.agent(app);
  const guest=await models.users.create({fullName:'Other Student',email:'other-payu-student@example.com',mobileNumber:'+919812345601',
    passwordHash:await bcrypt.hash('HostedCheckout!123',4),emailVerified:true});
  const writeOther=(path:string)=>other.post(path).set('Origin',origin).set('X-DInterns','web');
  await writeOther('/api/auth/login').send({identifier:guest.email,password:'HostedCheckout!123'}).expect(200);
  const otherAttempt=await eligibleLab(guest._id);
  await writeOther('/api/payments/virtual-lab/order').send({labAttemptId:otherAttempt,promoCode:code}).expect(400);
  const quote=(await write('/api/payments/promo/quote').send({product:'virtual-lab',referenceId:attempt,code}).expect(200)).body.data;
  assert.equal(quote.amountInPaise,0);
  const redeem=(await write('/api/payments/virtual-lab/order').send({labAttemptId:attempt,promoCode:code}).expect(200)).body.data;
  assert.equal(redeem.status,'paid');
  assert.equal(redeem.amountInPaise,0);
  assert.equal(await models.referralRewards.countDocuments({paymentId:redeem._id}),0);
  assert.equal(String((await models.labPayments.findById(redeem._id))?.bundlePaymentId),order._id);
  const labId='DI/LAB/0123456789ABCDEF1234';
  await models.labCertificates.create({attemptId:attempt,userId,paymentId:redeem._id,certificateId:labId,
    candidateName:'Maya Kumar',domainName:definition.title,hours:6,issueDate:new Date(),status:'issued',testMode:true});
  assert.equal((await write('/api/certificates/verify').send({id:labId}).expect(200)).body.data.status,'issued');
  const replacement=await eligibleLab(userId);
  await write('/api/payments/virtual-lab/order').send({labAttemptId:replacement,promoCode:code}).expect(409);

  refunds.set('6200190',{bundleRefund:{mihpayid:'6200190',amt:'129.00',status:'success',action:'refund'}});
  await api.post(webhook).send({action:'refund',merchantTxnId:fields.txnid,key:merchantKey,mihpayid:'6200190',status:'success',amt:'129.00'}).expect(200);
  assert.ok((await models.promos.findById(promo._id))?.revokedAt);
  assert.equal((await models.labPayments.findById(redeem._id))?.status,'refunded');
  assert.equal((await write('/api/certificates/verify').send({id:labId}).expect(200)).body.data.status,'revoked');
  await write('/api/payments/promo/quote').send({product:'virtual-lab',referenceId:replacement,code}).expect(400);
});

test('already-paid internships unlock their certificate without a second checkout or a review',async()=>{
  const row=await enrollment('DI/PY/000005');
  await models.enrollments.updateOne({_id:row._id},{$set:{internshipStatus:stages.review,certificatePaymentStatus:'paid'}});
  const payment=await models.payments.create({enrollmentId:row._id,userId,status:'paid',amountInPaise:9900,currency:'INR'});
  const path='/api/student/enrollments/'+row._id;
  await student.get('/api/student/enrollments').expect(200).expect(({body})=>{
    assert.equal(body.data.items.find((item:{_id:string})=>item._id===String(row._id))?.certificateStatus,'issued');
  });
  await student.get(path+'/certificate').set('X-DInterns','web').expect(200);
  await student.get(path+'/recommendation-letter').set('X-DInterns','web').expect(404);
  await write('/api/payments/create-order').send({enrollmentId:String(row._id)}).expect(409);
  assert.equal(await models.payments.countDocuments({enrollmentId:row._id}),1);
  assert.equal(await models.certificates.countDocuments({enrollmentId:row._id,paymentId:payment._id}),1);
});

test('an outstanding pre-approval PayU checkout still credits the saved internship once',async()=>{
  const draft={certificateName:'Maya Kumar',taskLinks:['https://example.com/task1','https://example.com/task2'],linkedinPostLink:'https://example.com/offer'};
  const row=await models.enrollments.create({
    userId,studentInternshipId:'DI/PY/000004',domainName:'Python',applicationDetails:{fullName:'Maya Kumar'},
    applicationStatus:'approved',internshipStatus:stages.active,submissionVersion:0,totalTasks:4,minimumRequiredTasks:2,
    taskDocumentAccessedAt:new Date(),deadlineAt:new Date(Date.now()-1000),submissionDraft:draft,
  });
  const olderId='di'+'a'.repeat(22),txnId='di'+'b'.repeat(22),code='HALF099';
  const account={email:'payu-student@example.com',fullName:'Maya Kumar',mobileNumber:'+919812345600'} as Parameters<typeof payuCheckout>[3];
  const fields=payuCheckout(txnId,4950,'DInterns Internship Task Submission',account).fields;
  const initialFields=payuCheckout(olderId,9900,'DInterns Internship Task Submission',account).fields;
  const payment=await models.payments.create({userId,enrollmentId:row._id,currency:'INR',amountInPaise:4950,originalAmountInPaise:9900,
    promoCode:code,status:'created',testMode:true,gatewayOrderId:txnId,payuOrderIds:[txnId,olderId],
    supersededPayuOrders:{ids:[olderId],amountInPaise:9900},
  });
  await write('/api/payments/create-order').send({enrollmentId:String(row._id),promoCode:code}).expect(409);
  const tracker=await student.get('/api/student/enrollments/'+row._id).expect(200);
  assert.equal(tracker.body.data.internshipStatus,stages.expired);
  providerResult(fields,'1004');
  await postForm(webhook,callback(fields)).expect(200);
  await postForm(webhook,callback(fields)).expect(200);
  assert.equal(await models.submissions.countDocuments({enrollmentId:row._id}),1);
  const submission=await models.submissions.findOne({enrollmentId:row._id}).lean();
  assert.equal(submission?.status,'pending');
  assert.equal((await models.enrollments.findById(row._id))?.reapplyUntil,undefined);
  assert.deepEqual(submission?.paymentReceipt,{originalAmountInPaise:9900,amountInPaise:4950,discountInPaise:4950,promoCode:code,testMode:true});
  providerResult(initialFields,'1005');
  await postForm(webhook,callback(initialFields)).expect(200);
  await postForm(webhook,callback(initialFields)).expect(200);
  assert.equal(await models.supersededPayuPayments.countDocuments({_id:initialFields.txnid,amountInPaise:9900}),1);
  assert.equal(await models.submissions.countDocuments({enrollmentId:row._id}),1);
  assert.equal((await models.payments.findById(payment._id))?.status,'paid');
});

test('an abandoned PayU exam checkout can use a full promo, while a processing payment cannot be repriced',async()=>{
  const examId=new mongoose.Types.ObjectId();
  await models.examAttempts.create({examId,userId,examName:'Python',passed:true,active:false,submittedAt:new Date()});
  const code='FREE017';
  await models.promos.create({code,product:'skill',percent:100,maxUsers:1,used:0,audience:'everyone',expiresAt:new Date(Date.now()+86_400_000)});
  const body={examId:String(examId)};
  const initial=(await write('/api/payments/exam/order').send(body).expect(200)).body.data;
  const fields=verifyFields(initial,'29.00');
  const quote={product:'skill',referenceId:body.examId,code};
  await write('/api/payments/promo/quote').send(quote).expect(200).expect(({body})=>assert.equal(body.data.amountInPaise,0));
  providerResult(fields,'2020','pending');
  await write('/api/payments/exam/order').send({...body,promoCode:code}).expect(409);
  assert.equal((await models.promos.findOne({code}))?.used,0);
  providerResult(fields,'2020','usercancelled');
  const settled=(await write('/api/payments/exam/order').send({...body,promoCode:code}).expect(200)).body.data;
  assert.equal(settled.status,'paid');
  assert.equal(settled.amountInPaise,0);
  assert.equal(await models.examCertificates.countDocuments({examId}),1);
});

test('exam payment retries receive a new PayU transaction and a verified capture creates one certificate',async()=>{
  const examId=new mongoose.Types.ObjectId();
  const attempt=await models.examAttempts.create({examId,userId,examName:'Python',passed:true,active:false,submittedAt:new Date()});
  const path='/api/payments/exam/order',body={examId:String(examId)};
  const initial=(await write(path).send(body).expect(200)).body.data;
  const fields=verifyFields(initial,'29.00');
  assert.equal((await write(path).send(body).expect(200)).body.data.orderId,fields.txnid);
  providerResult(fields,'2001','failed');
  await postForm(webhook,callback(fields,'failure')).expect(200);
  assert.equal(await models.examCertificates.countDocuments({examId}),0);
  const retried=(await write(path).send(body).expect(200)).body.data;
  const second=verifyFields(retried,'29.00');
  assert.notEqual(second.txnid,fields.txnid);
  await postForm(webhook,callback(fields,'failure')).expect(200);
  const pending=(await write(path).send(body).expect(200)).body.data;
  assert.equal(pending.orderId,second.txnid);
  providerResult(second,'2002','pending');
  const verifying=(await write(path).send(body).expect(200)).body.data;
  assert.equal(verifying.status,'pending');
  assert.equal(verifying.orderId,second.txnid);
  assert.equal(verifying.checkout,undefined);
  const verifyPath='/api/payments/exam/'+retried._id+'/reconcile';
  await api.post(verifyPath).set('Origin',origin).set('X-DInterns','web').expect(401);
  assert.equal((await write(verifyPath).expect(200)).body.data.status,'pending');
  assert.equal(await models.examCertificates.countDocuments({examId}),0);
  providerResult(second,'2002');
  assert.equal((await write(verifyPath).expect(200)).body.data.status,'paid');
  await postForm(returnPath,callback(second)).expect(303)
    .expect('Location',origin+'/skill-certification/attempts/'+attempt._id+'?paymentReturn=payu');
  await postForm(webhook,callback(second)).expect(200);
  assert.equal(await models.examCertificates.countDocuments({examId,status:'issued',testMode:true}),1);
  const pdfPath='/api/student/examinations/'+examId+'/certificate';
  await student.get(pdfPath).set('X-DInterns','web').expect(409);
  await write(pdfPath+'/reissue').expect(409);
  await write('/api/student/site-review').send({rating:1,text:'I would like clearer exam instructions.',consent:false}).expect(201);
  await student.get(pdfPath).set('X-DInterns','web').expect('Content-Type',/application\/pdf/).expect(200);
  const refreshed=(await write(pdfPath+'/reissue').expect(200)).body.data;
  assert.equal((await models.examCertificates.findOne({examId,status:'issued'})).issueDate.toISOString(),refreshed.issueDate);
  await write('/api/student/site-review').send({rating:5,text:'A duplicate submission.'}).expect(200);
  assert.equal(await models.siteReviews.countDocuments({userId}),1);
  refunds.set('2002',{ref1:{mihpayid:'2002',amt:'4.00',status:'success',action:'refund'}});
  await api.post(webhook).send({action:'refund',merchantTxnId:second.txnid,key:merchantKey,mihpayid:'2002',status:'success'}).expect(200);
  const afterRefund=await models.examPayments.findById(retried._id);
  assert.equal(afterRefund?.status,'paid');
  assert.equal(afterRefund?.refundAmount,400);
  assert.equal(await models.examCertificates.countDocuments({examId,status:'issued'}),1);
});

test('PayU date-edit payment updates the certificate and document dates only after capture',async()=>{
  const row=await enrollment('DI/PY/000002');
  const original=await models.payments.create({enrollmentId:row._id,userId,status:'paid',amountInPaise:9900,currency:'INR'});
  const startDate=new Date('2026-01-01T00:00:00Z'),endDate=new Date('2026-02-01T00:00:00Z');
  const certificate=await models.certificates.create({
    enrollmentId:row._id,userId,paymentId:original._id,certificateId:'fixture-certificate',
    status:'issued',startDate,endDate,issueDate:endDate,documentVersion:1,
  });
  await models.offerLetters.create({enrollmentId:row._id,issueDate:startDate});
  const {body:{data}}=await write('/api/payments/date-edit/order').send({
    enrollmentId:String(row._id),startDate:'2026-02-02',endDate:'2026-03-02',
  }).expect(200);
  const fields=verifyFields(data,'19.00');
  await postForm(webhook,callback(fields)).expect(200);
  assert.equal((await models.certificates.findById(certificate._id))?.documentVersion,1);
  providerResult(fields,'3001');
  await postForm(webhook,callback(fields)).expect(200);
  await postForm(returnPath,callback(fields)).expect(303)
    .expect('Location',origin+'/student/internships/'+row._id+'?paymentReturn=payu&paymentId='+data._id+'&paymentFlow=date-edit');
  await postForm(webhook,callback(fields)).expect(200);
  const revised=await models.certificates.findById(certificate._id);
  assert.equal(revised?.documentVersion,2);
  assert.equal(revised?.issueDate.toISOString(),'2026-03-02T00:00:00.000Z');
  assert.equal((await models.offerLetters.findOne({enrollmentId:row._id}))?.issueDate.toISOString(),'2026-02-02T00:00:00.000Z');
  refunds.set('3001',{ref1:{mihpayid:'3001',amt:'3.00',status:'success',action:'refund'}});
  await api.post(webhook).send({action:'refund',merchantTxnId:fields.txnid,key:merchantKey,mihpayid:'3001',status:'success'}).expect(200);
  const afterRefund=await models.certificateDatePayments.findById(data._id);
  assert.equal(afterRefund?.status,'paid');
  assert.equal(afterRefund?.refundAmount,300);
});
