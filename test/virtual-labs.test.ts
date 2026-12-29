import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {createHmac} from 'node:crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import supertest from 'supertest';

const origin='http://localhost:5173';
const webhookSecret='virtual-lab-webhook-secret';
process.env.NODE_ENV='test';
process.env.MONGODB_URI='mongodb://127.0.0.1:27017/dinterns';
process.env.MONGODB_URI2='mongodb://127.0.0.1:27017/dinterns_virtual_labs';
process.env.FRONTEND_URL=origin;
process.env.JWT_SECRET='virtual-labs-local-access-token-secret';
process.env.JWT_REFRESH_SECRET='virtual-labs-local-refresh-token-secret';
process.env.PAYU_MERCHANT_KEY='';
process.env.PAYU_MERCHANT_SALT='';
process.env.RAZORPAY_KEY_ID='rzp_test_virtuallabs';
process.env.RAZORPAY_KEY_SECRET='virtual-lab-order-secret';
process.env.RAZORPAY_WEBHOOK_SECRET=webhookSecret;

const {config}=await import('../src/config.js');
const {createApp}=await import('../src/app.js');
const {models,users,labPayments,labCertificates}=await import('../src/models.js');
const {labStorage}=await import('../src/lab-storage.js');
const app=createApp(),api=supertest(app),admin=supertest.agent(app),student=supertest.agent(app),other=supertest.agent(app);
const path='/api/student/virtual-labs';
const write=(req:ReturnType<typeof api.post>)=>req.set('Origin',origin).set('X-DInterns','web');
let main:MongoMemoryReplSet,secondary:MongoMemoryReplSet;

before(async()=>{
  main=await MongoMemoryReplSet.create({replSet:{count:1}});
  secondary=await MongoMemoryReplSet.create({replSet:{count:1}});
  config.MONGODB_URI2=secondary.getUri();
  await mongoose.connect(main.getUri('dinterns'));
  await Promise.all(models.map(model=>model.init()));
  const password='LabUser@2345';
  const passwordHash=await bcrypt.hash(password,4);
  for(const [number,role,agent] of [[1,'admin',admin],[2,'student',student],[3,'student',other]] as const){
    const email='virtual-lab'+number+'@example.com';
    await users.create({fullName:'Lab User '+number,email,mobileNumber:'981234560'+number,passwordHash,role,emailVerified:true});
    await write(agent.post('/api/auth/login')).send({identifier:email,password}).expect(200);
  }
});
after(async()=>{
  await mongoose.disconnect();
  await Promise.all([main?.stop(),secondary?.stop()]);
});

test('storage reports lab collections separately and cleans only opted-in old workspace backups',async()=>{
  const base='/api/admin/operations/storage';
  const {students}=await labStorage();
  const id=new mongoose.Types.ObjectId();
  await students.collection.insertOne({_id:id,revision:1,active:{draft:{code:'keep'},previousWorkspace:{savedAt:new Date(0)}},awards:[]});
  const report=(await admin.get(base+'/labs').expect(200)).body.data;
  assert.equal(report.status,'online');
  assert.ok(report.rows.some((r:{name:string;count:number})=>r.name==='students'&&r.count===1));
  const {runRetentionSweep}=await import('../src/retention.js');
  await runRetentionSweep();
  assert.ok((await students.findById(id))?.active?.previousWorkspace);
  await write(admin.patch(base+'/rules')).send({key:'backup',previous:0,days:7}).expect(200);
  await runRetentionSweep();
  const saved=await students.findById(id);
  assert.deepEqual(saved?.active?.draft,{code:'keep'});
  assert.equal(saved?.active?.previousWorkspace,undefined);
  await students.deleteOne({_id:id});
  await write(admin.patch(base+'/rules')).send({key:'backup',previous:7,days:0}).expect(200);
});

test('domain labs persist on the second database, enforce progression and preserve awards across switches',async()=>{
  const catalogue=(await api.get('/api/virtual-labs').expect(200)).body.data;
  assert.deepEqual(catalogue.map((lab:{slug:string})=>lab.slug).sort(),[
    'android-development','artificial-intelligence','backend-development','bioinformatics','c-programming','circuit-designing','cloud-computing',
    'cpp-programming','cyber-security','data-analytics','digital-marketing','frontend-development','full-stack-development','java-programming',
    'machine-learning','pcb-design','python-programming','ui-ux-design',
  ]);
  for(const lab of catalogue)assert.ok(lab.minutes>=360);
  await student.get('/api/admin/virtual-labs').expect(403);
  const definitions=(await admin.get('/api/admin/virtual-labs').expect(200)).body.data;
  const frontend=definitions.find((row:{slug:string})=>row.slug==='frontend-development');
  const source=structuredClone(frontend.definition);
  source.tasks[2].minutes=230;
  const configured=(await write(admin.patch('/api/admin/virtual-labs/'+frontend._id))
    .send({revision:frontend.revision,definition:source}).expect(200)).body.data;
  frontend.revision=configured.revision;
  const published={...source,title:'Accessible Frontend',slug:'accessible-frontend',published:false};
  const custom=(await write(admin.post('/api/admin/virtual-labs')).send(published).expect(201)).body.data;
  assert.equal((await api.get('/api/virtual-labs')).body.data.length,catalogue.length);
  await write(admin.patch('/api/admin/virtual-labs/'+custom._id)).send({revision:1,definition:{...published,published:true}}).expect(200);
  assert.equal((await api.get('/api/virtual-labs')).body.data.length,catalogue.length+1);
  assert.equal(await mongoose.connection.db!.listCollections({name:'definitions'}).hasNext(),false);
  const stored=await labStorage();
  assert.equal(stored.students.db.name,'dinterns_virtual_labs');

  let state=(await write(student.post(path+'/start')).send({slug:'frontend-development'}).expect(201)).body.data;
  const attemptId=state.active._id,attemptPath=path+'/'+attemptId;
  await api.get(path+'/catalogue').expect(401);
  await api.get(path+'/awards').expect(401);
  assert.deepEqual((await student.get(path+'/awards').expect(200)).body.data,[]);
  const studentsPath='/api/admin/virtual-labs/'+frontend._id+'/students';
  await student.get(studentsPath).expect(403);
  const labCount=(await admin.get('/api/admin/virtual-labs').expect(200)).body.data.find((row:{_id:string})=>row._id===frontend._id);
  assert.equal(labCount.studentCount,1);
  const briefing=(await admin.get(studentsPath).expect(200)).body.data;
  assert.equal(briefing.total,1);
  assert.equal(briefing.items[0].email,'virtual-lab2@example.com');
  assert.equal(briefing.items[0].status,'Briefing pending');
  assert.equal(briefing.items[0].task,'Build the product catalogue');
  assert.equal(briefing.items[0].draft,undefined);
  const visibilityPath='/api/admin/virtual-labs/'+frontend._id+'/visibility';
  const hide={revision:frontend.revision,published:false};
  await write(other.patch(visibilityPath)).send(hide).expect(403);
  const hidden=(await write(admin.patch(visibilityPath)).send(hide).expect(200)).body.data;
  assert.equal(hidden.definition.published,false);
  assert.deepEqual(hidden.definition.tasks,source.tasks);
  assert.equal((await api.get('/api/virtual-labs').expect(200)).body.data.some((item:{slug:string})=>item.slug===frontend.slug),false);
  await write(other.post(path+'/start')).send({slug:frontend.slug}).expect(404);
  assert.equal((await student.get(path).expect(200)).body.data.active._id,attemptId);
  await write(admin.patch(visibilityPath)).send(hide).expect(409);
  await write(admin.patch(visibilityPath)).send({revision:hidden.revision,published:true}).expect(200);
  assert.equal((await api.get('/api/virtual-labs').expect(200)).body.data.some((item:{slug:string})=>item.slug===frontend.slug),true);
  await write(other.post(attemptPath+'/accept')).send({revision:state.revision}).expect(404);
  await write(student.post('/api/payments/virtual-lab/order')).send({labAttemptId:attemptId}).expect(409);
  assert.equal(state.active.task.checks,undefined);
  state=(await write(student.post(attemptPath+'/accept')).send({revision:state.revision}).expect(200)).body.data;
  const internFiles={html:'<main><article><button>Shop</button></article></main>',css:'@media (max-width: 540px) {}',js:'',api:'[]'};
  const saved=(await write(student.patch(attemptPath+'/draft')).send({revision:state.revision,files:internFiles}).expect(200)).body.data;
  assert.equal((await student.get(path)).body.data.active.draft.html,internFiles.html);
  assert.ok(saved.savedAt);
  await write(student.patch(attemptPath+'/draft')).send({revision:state.revision,files:internFiles}).expect(409);
  const checkPath=attemptPath+'/checks';
  const input={revision:saved.revision,files:internFiles};
  await write(other.post(checkPath)).send(input).expect(404);
  const incomplete=(await write(student.post(checkPath)).send({...input,files:{...internFiles,css:''}}).expect(200)).body.data;
  assert.match(incomplete.checks.find((check:{passed:boolean})=>!check.passed).reproduce,/styles\.css/);
  const preview=(await write(student.post(checkPath)).send(input).expect(200)).body.data;
  const preSubmission=(await student.get(path)).body.data;
  assert.equal(preSubmission.revision,saved.revision);
  assert.equal(preSubmission.active.submissions.length,0);
  const activityPath='/api/admin/activity';
  assert.equal((await admin.get(activityPath).expect(200)).body.data.sections['virtual-labs'],false);
  state=(await write(student.post(attemptPath+'/submit')).send({revision:saved.revision,files:internFiles}).expect(200)).body.data;
  assert.deepEqual(state.active.submissions[0].checks,preview.checks);
  const activity=(await admin.get(activityPath).expect(200)).body.data;
  assert.equal(activity.sections['virtual-labs'],true);
  const labNotice=(item:{href:string})=>item.href==='/admin/virtual-labs';
  assert.equal((await admin.get('/api/notifications').expect(200)).body.data.items.filter(labNotice).length,1);
  assert.equal((await student.get('/api/notifications').expect(200)).body.data.items.some(labNotice),false);
  await write(admin.patch(activityPath)).send({section:'virtual-labs',through:activity.through}).expect(200);
  assert.equal((await admin.get(activityPath)).body.data.sections['virtual-labs'],false);
  assert.equal(state.active.submissions[0].status,'pending');
  assert.equal(state.active.level,0);
  assert.equal((await admin.get(studentsPath).expect(200)).body.data.items[0].status,'Awaiting review');
  async function approve(){
    const [entry]=(await admin.get('/api/admin/virtual-labs/reviews').expect(200)).body.data;
    await write(admin.post('/api/admin/virtual-labs/reviews/'+entry.attemptId)).send({userId:entry.userId,revision:entry.revision,decision:'approved',feedback:'All requirements met.'}).expect(200);
    return (await student.get(path).expect(200)).body.data;
  }
  state=await approve();
  assert.equal(state.active.level,1);
  assert.equal((await admin.get(studentsPath+'?level=0').expect(200)).body.data.total,0);
  const junior=(await admin.get(studentsPath+'?level=1').expect(200)).body.data.items[0];
  assert.equal(junior.level,'Junior Developer');
  assert.equal(junior.completed,1);
  assert.equal(state.active.draft.html,internFiles.html);
  assert.match(state.active.task.handoff,/catalogue/i);
  const juniorFiles={...internFiles,html:'<section id="cart"></section>',js:'window.addEventListener("load", () => localStorage.setItem("cart", "[]"));'};
  await write(student.post(attemptPath+'/submit')).send({revision:state.revision,files:juniorFiles}).expect(200);
  state=await approve();
  assert.equal(state.active.level,2);
  assert.equal(state.active.locked,true);
  const catalogueProgress=(await student.get(path+'/catalogue').expect(200)).body.data;
  assert.equal(catalogueProgress.active.locked,true);
  assert.equal(catalogueProgress.active.amount,4900);
  assert.equal(catalogueProgress.awards[0].level,'junior');
  assert.ok(!('draft' in catalogueProgress.active));
  assert.equal(state.active.task,null);
  assert.equal(state.active.draft,null);
  await student.get(path+'/awards/'+attemptId+'/pdf').expect('Content-Type',/application\/pdf/).expect(200);
  await student.get(path+'/awards/'+attemptId+'/senior/pdf').expect(404);
  assert.equal(state.awards[0].durationMinutes,220);
  assert.equal(state.awards[0].hours,220/60);
  assert.equal(state.awards[0].certificateId,undefined);
  const learning=(await student.get(path+'/learning').expect(200)).body.data;
  assert.equal(learning.awards[0].attemptId,attemptId);
  assert.deepEqual(Object.keys(learning.active).sort(),['level','slug','title']);
  const juniorAwards=(await student.get(path+'/awards').expect(200)).body.data;
  assert.deepEqual(juniorAwards.map(({level,slug}:{level:string;slug:string})=>({level,slug})),[{level:'junior',slug:'frontend-development'}]);
  await other.get(path+'/awards/'+attemptId+'/pdf').expect(404);
  await write(student.post(attemptPath+'/submit')).send({revision:state.revision,files:juniorFiles}).expect(403);
  await write(student.post(checkPath)).send({revision:state.revision,files:juniorFiles}).expect(403);

  await write(admin.post('/api/admin/promos')).send({code:'LABFREE',product:'virtual-lab',percent:100,audience:'everyone',maxUsers:2,expiryDate:'2035-01-01'}).expect(201);
  const quote=await write(student.post('/api/payments/promo/quote')).send({product:'virtual-lab',referenceId:attemptId,code:'LABFREE'}).expect(200);
  assert.equal(quote.body.data.originalAmountInPaise,4900);
  assert.equal(quote.body.data.amountInPaise,0);
  await write(student.post('/api/payments/virtual-lab/order')).send({labAttemptId:attemptId,promoCode:'LABFREE'}).expect(200);
  state=(await student.get(path)).body.data;
  assert.equal(state.active.locked,false);
  assert.equal((await student.get(path+'/catalogue').expect(200)).body.data.active.locked,false);
  assert.ok(state.active.task);
  const senior=(await admin.get(studentsPath+'?level=2').expect(200)).body.data.items[0];
  assert.equal(senior.payment.status,'paid');
  assert.equal(senior.payment.amountInPaise,0);
  const receipt=(await admin.get('/api/admin/payments/'+senior.payment._id).expect(200)).body.data;
  assert.equal(receipt.labAttemptId,attemptId);
  assert.equal(receipt.kind,'virtual-lab');
  await student.get(path+'/awards/'+attemptId+'/senior/pdf').expect(404);
  const completedFiles={...juniorFiles,html:juniorFiles.html+'<form aria-live="polite"></form>',js:juniorFiles.js+'; event.preventDefault()'};
  await write(student.post(attemptPath+'/submit')).send({revision:state.revision,files:completedFiles}).expect(200);
  state=await approve();
  const verified=state.awards.find((award:{level:string})=>award.level==='senior');
  assert.equal(verified.durationMinutes,450);
  assert.equal(verified.hours,7.5);
  assert.match(verified.certificateId,/^DI\/LAB\/[A-F0-9]{20}$/);
  assert.equal((await labCertificates.findOne({attemptId}))?.certificateId,verified.certificateId);
  assert.equal(await stored.students.db.db!.listCollections({name:labCertificates.collection.name}).hasNext(),false);
  await student.get(path+'/awards/'+attemptId+'/senior/pdf').expect('Content-Type',/application\/pdf/).expect(200);
  await other.get(path+'/awards/'+attemptId+'/senior/pdf').expect(404);
  const awardPath=path+'/awards/'+attemptId;
  await write(other.post(awardPath+'/junior/reissue')).expect(404);
  await write(other.post(awardPath+'/senior/reissue')).expect(404);
  const juniorDate=(await write(student.post(awardPath+'/junior/reissue')).expect(200)).body.data.issueDate;
  assert.equal((await student.get(path+'/learning')).body.data.awards[0].issuedAt,juniorDate);
  const seniorDate=(await write(student.post(awardPath+'/senior/reissue')).expect(200)).body.data.issueDate;
  assert.equal((await labCertificates.findOne({attemptId}))?.issueDate.toISOString(),seniorDate);
  const publicResult=(await write(api.post('/api/certificates/verify')).send({id:verified.certificateId}).expect(200)).body.data;
  assert.equal(publicResult.type,'virtual-lab');
  assert.equal(publicResult.durationMinutes,450);
  assert.equal(publicResult.hours,7.5);
  // Simulate an issued certificate from before durations were stored.
  await labCertificates.updateOne({attemptId},{$set:{hours:6},$unset:{durationMinutes:1}});
  const legacy=(await write(api.post('/api/certificates/verify')).send({id:verified.certificateId}).expect(200)).body.data;
  assert.equal(legacy.durationMinutes,450);
  assert.equal((await labCertificates.findOne({attemptId}))?.durationMinutes,450);
  await write(student.post(path+'/start')).send({slug:'backend-development'}).expect(409);
  state=(await write(student.post(path+'/start')).send({slug:'backend-development',replaceAttemptId:attemptId}).expect(201)).body.data;
  assert.equal((await admin.get(studentsPath).expect(200)).body.data.total,0);
  assert.equal(state.active.submissions.length,0);
  assert.equal(state.awards.length,2);
  assert.deepEqual(state.awards.map((award:{durationMinutes:number})=>award.durationMinutes),[220,450]);
  const switchedAwards=(await student.get(path+'/awards').expect(200)).body.data;
  assert.ok(switchedAwards.some((award:{slug:string;certificateId:string})=>
    award.slug==='frontend-development'&&award.certificateId===verified.certificateId));
  assert.deepEqual((await other.get(path+'/awards').expect(200)).body.data,[]);
  const listing=(await admin.get('/api/admin/certificates?kind=lab').expect(200)).body.data;
  const adminCert='/api/admin/certificates/'+listing.items[0]._id;
  const original=(await admin.get(adminCert).expect(200)).body.data;
  const correction={candidateName:'Dev Kumar',domainName:'Web development',issueDate:'2025-01-12',durationMinutes:480,reason:'Corrected record',updatedAt:original.updatedAt};
  await write(admin.post(adminCert+'/reissue')).send(correction).expect(200);
  await admin.get(adminCert+'/pdf').set('X-DInterns','web').expect(200);
  const check=(await write(api.post('/api/certificates/verify')).send({id:verified.certificateId}).expect(200)).body.data;
  assert.equal(check.domainName,correction.domainName);
  assert.equal(check.hours,8);
  assert.equal(check.candidateName,correction.candidateName);
  await student.get(awardPath+'/senior/pdf').expect(200);
  // Older completion records can still be linked to their lab after switching.
  await stored.students.updateOne({'awards.attemptId':new mongoose.Types.ObjectId(attemptId)},{$unset:{'awards.$[].slug':1}});
  const legacyAwards=(await student.get(path+'/awards').expect(200)).body.data;
  assert.ok(legacyAwards.some((award:{slug:string;certificateId:string})=>
    award.slug==='frontend-development'&&award.certificateId===verified.certificateId));
  assert.equal(String((await stored.students.findOne()).active?._id),state.active._id);
  await student.get(path+'/awards/'+attemptId+'/pdf').expect(200);

  const backendPath=path+'/'+state.active._id;
  state=(await write(student.post(backendPath+'/accept')).send({revision:state.revision}).expect(200)).body.data;
  const evaluation={html:'',css:'',js:'',api:JSON.stringify([
    {method:'GET',path:'/api/products',status:200,body:{count:2}},
    {method:'GET',path:'/api/products/sku-1',status:200,body:{id:'sku-1'}},
    {method:'GET',path:'/api/products/missing',status:404,body:{error:'product_not_found'}},
  ])};
  state=(await write(student.post(backendPath+'/submit')).send({revision:state.revision,files:evaluation}).expect(200)).body.data;
  assert.equal(state.active.level,1);
  assert.equal(state.active.submissions[0].status,'approved');
  const orderRoutes=[
    {method:'POST',path:'/api/orders',status:201,body:{state:'created'}},
    {method:'POST',path:'/api/orders',status:422,body:{error:'invalid_quantity'},when:{field:'quantity',operator:'atMost',value:0}},
    {method:'POST',path:'/api/orders',status:422,body:{error:'invalid_quantity'},when:{field:'quantity',operator:'missing'}},
    {method:'POST',path:'/api/orders',status:409,body:{error:'out_of_stock'},when:{field:'sku',operator:'equals',value:'sku-sold-out'}},
  ];
  const apiResult=await write(student.post('/api/lab-tools/request')).send({routes:JSON.stringify(orderRoutes),request:{method:'POST',path:'/api/orders',body:{quantity:0}}}).expect(200);
  assert.equal(apiResult.body.data.status,422);
  const failed=(await write(student.post(backendPath+'/submit')).send({revision:state.revision,files:{...evaluation,api:JSON.stringify(orderRoutes.slice(0,2))}}).expect(200)).body.data;
  assert.equal(failed.active.level,1);
  assert.equal(failed.active.submissions[1].status,'revision');
  state=(await write(student.post(backendPath+'/submit')).send({revision:failed.revision,files:{...evaluation,api:JSON.stringify(orderRoutes)}}).expect(200)).body.data;
  assert.equal(state.active.level,2);
  assert.equal(state.active.locked,true);
  assert.equal(state.awards.length,3);
  const checkout=(await admin.get('/api/admin/payments?kind=virtual-lab').expect(200)).body.data.items;
  assert.equal(checkout[0].programName,'Frontend Development');
  assert.equal(checkout[0].promoCode,'LABFREE');
});

test('signed paid capture and refund control Senior access',async()=>{
  const {students}=await labStorage();
  const row=await students.findOne().orFail();
  const active=row.active!;
  const payment=await labPayments.create({userId:row._id,labAttemptId:active._id,status:'pending',testMode:true,
    amountInPaise:4900,currency:'INR',gatewayOrderId:'order_labs1',domainName:active.definition.title});
  function capture(amount:number,refunded?:number){
    const payload=JSON.stringify({event:'payment.captured',payload:{payment:{entity:{id:'pay_labs1',order_id:'order_labs1',amount,currency:'INR',status:'captured',amount_refunded:refunded}}}});
    return api.post('/api/payments/webhook').set('Content-Type','application/json')
      .set('X-Razorpay-Signature',createHmac('sha256',webhookSecret).update(payload).digest('hex')).send(payload);
  }
  await capture(1).expect(409);
  await capture(4900).expect(200);
  await capture(4900).expect(200);
  assert.equal((await labPayments.findById(payment._id))?.status,'paid');
  assert.equal((await student.get(path)).body.data.active.locked,false);
  await capture(4900,4900).expect(200);
  assert.equal((await student.get(path)).body.data.active.locked,true);
});

test('domain toolchains expose the right project file, save drafts and support manual review',async()=>{
  const catalogue=(await api.get('/api/virtual-labs').expect(200)).body.data;
  const bySlug=Object.fromEntries(catalogue.map((item:{slug:string;toolchain?:string})=>[item.slug,item.toolchain]));
  assert.equal(bySlug['c-programming'],'c');
  assert.equal(bySlug['cpp-programming'],'cpp');
  assert.equal(bySlug['python-programming'],'python');
  assert.equal(bySlug['android-development'],'kotlin');
  assert.equal(bySlug['cloud-computing'],'terraform');
  assert.equal(bySlug['circuit-designing'],'spice');
  assert.equal(bySlug['pcb-design'],'kicad');
  assert.equal(bySlug['frontend-development'],undefined);

  let state=(await write(other.post(path+'/start')).send({slug:'python-programming'}).expect(201)).body.data;
  const pythonPath=path+'/'+state.active._id;
  assert.match(state.active.draft.program,/import sys/);
  assert.equal(state.active.draft.html,'');
  assert.equal(state.active.task.browserChecks[0].expected,'2 350');
  const frame=await api.get('/api/lab-preview/python').expect(200);
  assert.match(frame.headers['content-security-policy'],/sandbox allow-scripts;.*worker-src blob:; connect-src 'none'/);
  assert.doesNotMatch(frame.headers['content-security-policy'],/allow-same-origin|'unsafe-eval'/);
  assert.equal(frame.headers['x-frame-options'],undefined);
  state=(await write(other.post(pythonPath+'/accept')).send({revision:state.revision}).expect(200)).body.data;
  const project={...state.active.draft,program:'print("2 350")'};
  await write(student.post(pythonPath+'/run')).send({revision:state.revision,source:project.program,stdin:''}).expect(404);
  await write(other.post(pythonPath+'/run')).send({revision:state.revision,source:project.program,stdin:''}).expect(503);
  const saved=(await write(other.patch(pythonPath+'/draft')).send({revision:state.revision,files:project}).expect(200)).body.data;
  assert.equal((await other.get(path)).body.data.active.draft.program,project.program);
  state=(await write(other.post(pythonPath+'/submit')).send({revision:saved.revision,files:project}).expect(200)).body.data;
  assert.equal(state.active.submissions[0].status,'pending');
  assert.deepEqual(state.active.submissions[0].checks,[]);
  const review=(await admin.get('/api/admin/virtual-labs/reviews').expect(200)).body.data.find((item:{attemptId:string})=>item.attemptId===state.active._id);
  assert.equal(review.toolchain,'python');
  assert.equal(review.submission.files.program,project.program);

  for(const slug of ['c-programming','cpp-programming','java-programming','android-development']){
    state=(await write(other.post(path+'/start')).send({slug,replaceAttemptId:state.active._id}).expect(201)).body.data;
    assert.equal(state.active.task.browserChecks.length,slug==='c-programming'?2:slug==='android-development'?3:1);
    assert.equal(state.active.runnerEnabled,false);
    assert.ok(state.active.task.browserChecks[0].stdin);
  }
  state=(await write(other.post(path+'/start')).send({slug:'ui-ux-design',replaceAttemptId:state.active._id}).expect(201)).body.data;
  const designPath=path+'/'+state.active._id;
  state=(await write(other.post(designPath+'/accept')).send({revision:state.revision}).expect(200)).body.data;
  const result=(await write(other.post(designPath+'/run')).send({revision:state.revision,source:state.active.draft.program,stdin:''}).expect(200)).body.data;
  assert.equal(result.exitCode,0);
  const invalid=(await write(other.post(designPath+'/run')).send({revision:state.revision,source:'<svg><rect></svg>',stdin:''}).expect(200)).body.data;
  assert.equal(invalid.exitCode,1);
  const checked=(await write(other.post(designPath+'/checks')).send({revision:state.revision,files:state.active.draft}).expect(200)).body.data;
  assert.equal(checked.checks[0].passed,true);
});

test('Virtual Labs maintenance pauses lab operations and checkout while retaining drafts and other services',async()=>{
  const route='/api/admin/settings/virtual-labs-maintenance';
  const status='/api/virtual-labs/status';
  const state=(await other.get(path).expect(200)).body.data;
  const active=path+'/'+state.active._id;
  const draft={...state.active.draft,program:state.active.draft.program+'\n'};
  assert.equal((await api.get(status).expect(200)).body.data.maintenance,false);
  await write(other.patch(route)).send({enabled:true}).expect(403);
  await write(admin.patch(route)).send({enabled:true}).expect(200);
  assert.equal((await api.get(status).expect(200)).body.data.maintenance,true);
  assert.equal((await admin.get('/api/admin/settings').expect(200)).body.data.virtualLabsMaintenance,true);
  await write(other.post(path+'/start')).send({slug:'frontend-development'}).expect(503);
  await write(other.post(active+'/accept')).send({revision:state.revision}).expect(503);
  await write(other.post(active+'/run')).send({revision:state.revision,source:draft.program,stdin:''}).expect(503);
  await write(other.post(active+'/checks')).send({revision:state.revision,files:draft}).expect(503);
  await write(other.post(active+'/submit')).send({revision:state.revision,files:draft}).expect(503);
  await write(other.post('/api/payments/virtual-lab/order')).send({labAttemptId:state.active._id}).expect(503);
  await write(other.post('/api/payments/promo/quote')).send({product:'virtual-lab',referenceId:state.active._id,code:'LABFREE'}).expect(503);
  await write(other.patch(active+'/draft')).send({revision:state.revision,files:draft}).expect(200);
  await api.get('/api/internships').expect(200);
  await api.get('/api/examinations').expect(200);
  await write(admin.patch(route)).send({enabled:false}).expect(200);
  assert.equal((await api.get(status).expect(200)).body.data.maintenance,false);
  const reopened=(await other.get(path).expect(200)).body.data;
  assert.equal(reopened.active.draft.program,draft.program);
  await write(other.post(active+'/checks')).send({revision:reopened.revision,files:draft}).expect(200);
});

test('confirmed switches replace drafts even with open Senior orders and keep late payments on the old attempt',async()=>{
  const user=await users.findOne({email:'virtual-lab3@example.com'}).orFail();
  const {students}=await labStorage();
  for(const [status,slug] of [['created','c-programming'],['pending','cpp-programming']] as const){
    const before=(await other.get(path).expect(200)).body.data;
    const attempt=before.active._id;
    const order='order_switch'+status;
    const payment=await labPayments.create({userId:user._id,labAttemptId:attempt,status,testMode:true,
      amountInPaise:4900,currency:'INR',gatewayOrderId:order,domainName:before.active.title});
    await students.updateOne({_id:user._id},{$set:{'active.level':2,'active.draft.program':'old draft'}});
    await write(other.post(path+'/start')).send({slug}).expect(409);
    await write(other.post(path+'/start')).send({slug,replaceAttemptId:attempt}).expect(201);
    const payload=JSON.stringify({event:'payment.captured',payload:{payment:{entity:{
      id:'pay_switch'+status,order_id:order,amount:4900,currency:'INR',status:'captured',amount_refunded:0}}}});
    await api.post('/api/payments/webhook').set('Content-Type','application/json')
      .set('X-Razorpay-Signature',createHmac('sha256',webhookSecret).update(payload).digest('hex')).send(payload).expect(200);
    assert.equal((await labPayments.findById(payment._id))?.status,'paid');
    const state=(await other.get(path).expect(200)).body.data;
    assert.equal(state.active.slug,slug);
    assert.notEqual(state.active._id,attempt);
    assert.notEqual(state.active.draft.program,'old draft');
    assert.deepEqual(state.active.submissions,[]);
    assert.deepEqual(state.awards,before.awards);
    assert.equal(state.active.level,0);
    assert.equal(state.active.payment,null);
  }
});
