import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {createHash,createHmac} from 'node:crypto';
import {Writable} from 'node:stream';
import {v2 as cloud,type UploadApiOptions,type UploadApiResponse} from 'cloudinary';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import {PDFArray,PDFDict,PDFDocument,PDFName,PDFString} from 'pdf-lib';
import supertest from 'supertest';

const origin='http://localhost:5173';
const secret='webhook-test-key';
const broadcastSegment='8f1fe813-1ada-4ccd-abdc-7293a2cbf951';
Object.assign(process.env,{
  NODE_ENV:'test',MONGODB_URI:'mongodb://127.0.0.1:27017/dinterns',JWT_SECRET:'test-access-key-with-at-least-32-characters',
  JWT_REFRESH_SECRET:'test-refresh-key-with-at-least-32-characters',FRONTEND_URL:origin,PUBLIC_SITE_URL:'https://dinterns.online',
  CLOUDINARY_CLOUD_NAME:'test-cloud',CLOUDINARY_API_KEY:'test-key',CLOUDINARY_API_SECRET:'test-secret',
  RESEND_API_KEY:'re_test_dinterns_local_fixture',RESEND_INBOUND_API_KEY:'re_test_inbox_fixture',BREVO_API_KEY:'brevo-test-fixture',
  RESEND_BROADCAST_API_KEY:'re_test_broadcast_fixture',RESEND_BROADCAST_SEGMENT_ID:broadcastSegment,
  MAIL_PROVIDERS_JSON:JSON.stringify([{id:'relay',name:'Test relay',adapter:'resend',url:'https://mail.example.com/emails',keyEnv:'MAIL_PROVIDER_RELAY_KEY'}]),
  MAIL_PROVIDER_RELAY_KEY:'relay-test-fixture',
  GEMINI_API_KEY:'gemini-test-fixture',GEMINI_MAIL_MODEL:'gemini-3.5-flash-lite',
  RESEND_WEBHOOK_SECRET:'whsec_'+Buffer.from('test-resend-signing-secret').toString('base64'),
  RAZORPAY_KEY_ID:'rzp_test_integration',RAZORPAY_KEY_SECRET:'local-payment-signature-key',RAZORPAY_WEBHOOK_SECRET:secret,
  PAYU_ENV:'test',PAYU_MERCHANT_KEY:'',PAYU_MERCHANT_SALT:'',PAYU_CALLBACK_BASE_URL:'',
});
const {createApp}=await import('../src/app.js');
const models=await import('../src/models.js');
const workflow=await import('../src/workflow.js');
const internshipLifecycle=await import('../src/internship-lifecycle.js');
const {deliverNextEmail}=await import('../src/email.js');
const {creditReferral}=await import('../src/coordinators.js');
const realFetch=globalThis.fetch;
const delivered:Array<{from:string;to:string[];subject:string;text:string;html:string;provider:'resend'|'brevo';headers?:Record<string,string>;tags?:{name:string;value:string}[]}>=[];
const brevoUrl='https://api.brevo.com/v3/smtp/email';
type BrevoTestMail={sender:{name:string;email:string};to:{email:string}[];subject:string;textContent:string;htmlContent:string};
function readBrevoMail(mail:BrevoTestMail){
  return {from:mail.sender.name+' <'+mail.sender.email+'>',to:mail.to.map(recipient=>recipient.email),
    subject:mail.subject,text:mail.textContent,html:mail.htmlContent,provider:'brevo' as const};
}
globalThis.fetch=async(input,options)=>{
  if(String(input)==='https://api.resend.com/emails'){
    delivered.push({...JSON.parse(String(options?.body)),provider:'resend'});
    return Response.json({id:'test-email'});
  }
  if(String(input)===brevoUrl){
    assert.equal(new Headers(options?.headers).get('api-key'),'brevo-test-fixture');
    const email=JSON.parse(String(options?.body));
    delivered.push(readBrevoMail(email));
    return Response.json({messageId:'brevo-test-email'},{status:201});
  }
  return realFetch(input,options);
};
async function latestOtp(address:string,subject:string){
  for(let retry=0;retry<50;retry++){
    const message=delivered.findLast(mail=>mail.to.includes(address)&&mail.subject===subject);
    const code=message?.text.match(/\b\d{6}\b/)?.[0];
    if(code)return code;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  throw new Error('Expected a test OTP email');
}
const api=supertest(createApp());
const admin=supertest.agent(createApp()),student=supertest.agent(createApp()),other=supertest.agent(createApp()),coordinator=supertest.agent(createApp());
let coordinatorApplicationId:string;
const write=(request:ReturnType<typeof api.post>)=>request.set('Origin',origin).set('X-DInterns','web');
async function certificateVerificationId(request:ReturnType<typeof api.get>,certificateId:string,linkCount:number){
  const response=await request.set('X-DInterns','web').buffer(true).parse((res,done)=>{
    const chunks:Buffer[]=[];
    res.on('data',(chunk:Buffer)=>chunks.push(chunk));
    res.on('end',()=>done(null,Buffer.concat(chunks)));
    res.on('error',done);
  }).expect('Content-Type',/application\/pdf/).expect(200);
  const pdf=await PDFDocument.load(response.body);
  assert.equal(pdf.getPageCount(),1);
  const links=pdf.getPage(0).node.Annots();
  assert.ok(links instanceof PDFArray);
  assert.equal(links.size(),linkCount);
  const verification=new URL('https://dinterns.online/verify-certificate');
  verification.searchParams.set('id',certificateId);
  for(let index=0;index<linkCount;index++){
    const uri=links.lookup(index,PDFDict).lookup(PDFName.of('A'),PDFDict).lookup(PDFName.of('URI'),PDFString);
    assert.equal(uri.decodeText(),verification.href);
  }
  return verification.searchParams.get('id');
}
const sign=(key:string,payload:string)=>createHmac('sha256',key).update(payload).digest('hex');
const initialPassword='Original!12345';
const newPassword='Updated!12345P';
const account=(number:number)=>({fullName:['Aarav Sharma','Maya Kumar','Neha Mehta','Anaya Singh'][number-1],email:'student'+number+'@example.com',mobileNumber:'981234560'+number,password:initialPassword,confirmPassword:initialPassword,accepted:true});
const authInput=(number:number,password=initialPassword)=>({identifier:account(number).email,password,remember:true});
let mongo:MongoMemoryReplSet|undefined;
let domainId:string;
async function signup(number:number,expected=201,referral?:string){
  const {body:{data}}=await api.get('/api/auth/challenge').expect(200);
  let proof=0;
  while(!createHash('sha256').update(data.challenge+':'+proof).digest('hex').startsWith(data.prefix))proof++;
  if(expected===409)await models.emailOtps.updateOne({email:account(number).email,purpose:'signup'},{$set:{sentAt:new Date(0)}});
  await write(api.post('/api/auth/signup/otp')).send({email:account(number).email,challenge:data.challenge,signature:data.signature,proof}).expect(200);
  const code=await latestOtp(account(number).email,'Verify your DInterns email');
  return write(api.post('/api/auth/signup')).send({...account(number),referral,code}).expect(expected);
}
before(async()=>{
  if(!process.env.TEST_MONGODB_URI) mongo=await MongoMemoryReplSet.create({replSet:{count:1,storageEngine:'wiredTiger'},binary:{version:'7.0.24'}});
  const uri=process.env.TEST_MONGODB_URI||mongo!.getUri();
  await mongoose.connect(uri,{dbName:'dinterns_test_'+Date.now()});
  await Promise.all(models.models.map(model=>model.init()));
});
after(async()=>{
  if(mongoose.connection.readyState===1){
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
  await mongo?.stop();
  globalThis.fetch=realFetch;
});
test('internship applications enforce two slots across concurrent requests and release a slot on task approval',async()=>{
  const applicant=supertest.agent(createApp());
  const user=await models.users.create({
    fullName:'Internship Applicant',email:'internship-limit@example.com',mobileNumber:'+919812345712',
    passwordHash:await bcrypt.hash(initialPassword,4),
  });
  await write(applicant.post('/api/auth/login')).send({identifier:user.email,password:initialPassword}).expect(200);
  const domainRows=await models.domains.create(['A','B','C','D'].map(suffix=>({
    domainCode:'LIMIT'+suffix,domainName:'Slot Test '+suffix,status:'active',version:1,
  })));
  try{
    const apply=(index:number)=>write(applicant.post('/api/student/applications')).send({
      domainId:String(domainRows[index]._id),fullName:user.fullName,email:user.email,
      gender:'Prefer not to say',college:'Sample College',course:'Computer Science',courseYear:'2',
    });
    const availability=async()=>(await applicant.get('/api/student/applications/availability').expect(200)).body.data;
    assert.deepEqual(await availability(),{used:0,limit:2,message:null});
    const results=await Promise.all([apply(0),apply(1),apply(2)]);
    assert.deepEqual(results.map(result=>result.status).sort(),[201,201,409]);
    const first=results.find(result=>result.status===201)!.body.data;
    const next=results.findLast(result=>result.status===201)!.body.data;
    const limitMessage=(await availability()).message;
    assert.match(limitMessage,/up to two internships/);
    assert.equal(results.find(result=>result.status===409)!.body.error.message,limitMessage);
    await models.enrollments.updateOne({_id:first._id},{$set:{applicationStatus:'approved',internshipStatus:workflow.stages.reviewing,submissionStatus:'pending'}});
    await apply(3).expect(409);
    await models.enrollments.updateOne({_id:first._id},{$set:{internshipStatus:workflow.stages.review,submissionStatus:'approved'}});
    assert.deepEqual(await availability(),{used:1,limit:2,message:null});
    await models.enrollments.updateOne({_id:next._id},{$set:{
      applicationStatus:'approved',internshipStatus:workflow.stages.expired,
      resumeStage:workflow.stages.active,reapplyUntil:new Date(Date.now()+86_400_000),
    }});
    await apply(3).expect(201);
    await write(applicant.post('/api/student/enrollments/'+next._id+'/reapply')).send({}).expect(200);
    assert.equal((await availability()).used,2);
  }finally{
    await models.enrollments.deleteMany({userId:user._id});
    await models.domains.deleteMany({_id:{$in:domainRows.map(domain=>domain._id)}});
    await models.notifications.deleteMany({userId:user._id});
    await models.sessions.deleteMany({userId:user._id});
    await models.users.deleteOne({_id:user._id});
  }
});
test('login limits failures per account and shares the limit across its email and mobile aliases',async()=>{
  const passwordHash=await bcrypt.hash(initialPassword,4);
  const target=await models.users.create({fullName:'Login Target',email:'login-target@example.com',mobileNumber:'+919812345710',passwordHash});
  const unrelated=await models.users.create({fullName:'Separate Account',email:'separate-account@example.com',mobileNumber:'+919812345711',passwordHash});
  for(let attempt=0;attempt<12;attempt++){
    const identifier=attempt%2?target.email:target.mobileNumber;
    await write(api.post('/api/auth/login')).send({identifier,password:'wrong-password'}).expect(401);
  }
  const blocked=await write(api.post('/api/auth/login')).send({identifier:target.email,password:initialPassword}).expect(429);
  const seconds=blocked.body.error.retryAfterSeconds;
  assert.equal(seconds,Number(blocked.headers['retry-after']));
  assert.ok(seconds>60&&seconds<=900);
  for(let attempt=0;attempt<13;attempt++){
    await write(api.post('/api/auth/login')).send({identifier:unrelated.email,password:initialPassword}).expect(200);
  }
});
test('verified signup, automatic login, policy acceptance, role checks and email password reset',async()=>{
  const enrolled=await signup(1);
  assert.equal(enrolled.body.data.emailVerified,true);
  assert.match(String(enrolled.headers['set-cookie']),/di_access=/);
  assert.match(String(enrolled.headers['set-cookie']),/di_refresh=/);
  assert.equal(enrolled.body.data.recoveryCodes,undefined);
  const counts=(await api.get('/api/community-counts').expect(200)).body.data;
  assert.deepEqual(counts,{live:false,students:22000,internships:20000,exams:7000,labs:6000,portfolios:11000});
  await api.get('/api/auth/me').set('Cookie',(enrolled.headers['set-cookie'] as unknown as string[]).map(cookie=>cookie.split(';')[0])).expect(200);
  await signup(1,409);
  await signup(4);
  await signup(3);
  await write(admin.post('/api/auth/login')).send(authInput(1)).expect(200);
  await admin.get('/api/admin/dashboard').expect(403);
  const displayPath='/api/admin/settings/site-display';
  const custom={live:false,students:16,internships:15,exams:8,labs:2,portfolios:0};
  await write(admin.patch(displayPath)).send(custom).expect(403);
  await write(api.post('/api/auth/login')).set('Origin','https://unauthorized.example').send(authInput(1)).expect(403);
  await models.users.updateOne({email:account(1).email},{$set:{role:'admin'}});
  await admin.get('/api/admin/dashboard').expect(200);
  await write(admin.patch(displayPath)).send({...custom,students:-1}).expect(400);
  await write(admin.patch(displayPath)).send(custom).expect(200);
  await api.get('/api/community-counts').expect(200).expect({data:custom});
  await write(admin.patch(displayPath)).send({...custom,live:true}).expect(200);
  const totals=(await api.get('/api/community-counts').expect(200)).body.data;
  assert.equal(totals.live,true);
  assert.equal(totals.students,await models.users.countDocuments({role:'student',accountStatus:'active'}));
  assert.equal(totals.labs,0);
  await write(admin.patch(displayPath)).send(custom).expect(200);
  await api.get('/api/community-counts').expect(200).expect({data:custom});
  await write(coordinator.post('/api/auth/login')).send(authInput(4)).expect(200);
  await coordinator.get('/api/coordinator').expect(403);
  const assessment={linkedinProfile:'https://www.linkedin.com/in/test-student/',monthlySignups:35,weeklyHours:5,
    promotionPlan:'Run a demo with our coding club and ask for feedback.',
    outreachSample:'Join our campus workshop to learn about internships.'};
  const college={...assessment,college:'Example Institute',city:'Delhi',branch:'Computer Science',year:'Third year',motivation:'Help students find projects'};
  for(const invalid of [{linkedinProfile:'https://linkedin.com.example.org/in/test'},{monthlySignups:-1},{monthlySignups:1.5},
    {weeklyHours:169},{promotionPlan:' '},{outreachSample:undefined},{motivation:''}]){
    await write(coordinator.post('/api/coordinator-application')).send({...college,policyAccepted:true,...invalid}).expect(400);
  }
  await write(coordinator.post('/api/coordinator-application')).send(college).expect(400);
  await write(coordinator.post('/api/coordinator-application')).send({...college,policyAccepted:false}).expect(400);
  await write(coordinator.post('/api/coordinator-application')).send({...college,policyAccepted:true}).expect(201);
  const application=(await coordinator.get('/api/coordinator-application').expect(200)).body.data;
  assert.ok(Number.isFinite(Date.parse(application.policyAcceptedAt)));
  const pending=(await admin.get('/api/admin/coordinators?status=pending').expect(200)).body.data;
  for(const [key,answer] of Object.entries(assessment)){
    assert.equal(application[key],answer);
    assert.equal(pending.items[0][key],answer);
  }
  coordinatorApplicationId=pending.items[0]._id;
  await write(coordinator.post('/api/admin/coordinators/'+coordinatorApplicationId+'/review')).send({decision:'approved'}).expect(403);
  await write(admin.post('/api/admin/coordinators/'+coordinatorApplicationId+'/review')).send({decision:'approved'}).expect(200);
  assert.equal((await coordinator.get('/api/auth/me').expect(200)).body.data.role,'coordinator');
  await coordinator.get('/api/student/dashboard').expect(200);
  const invited=(await coordinator.get('/api/coordinator').expect(200)).body.data;
  assert.equal(invited.commission.rows[0].commissionPaise,990);
  assert.equal(invited.signups,0);
  await signup(2,201,invited.inviteCode);
  const joined=(await coordinator.get('/api/coordinator').expect(200)).body.data;
  assert.equal(joined.signups,1);
  assert.ok(Date.parse(joined.termStartsAt)<Date.parse(joined.termEndsAt));
  const mine=(await coordinator.get('/api/coordinator/referrals').expect(200).expect('Cache-Control',/no-store/)).body.data;
  assert.equal(mine.total,1);
  assert.deepEqual(mine.items[0].internships,[]);
  assert.equal(mine.items[0].student.email,account(2).email);
  assert.deepEqual(Object.keys(mine.items[0].student).sort(),['email','fullName']);
  await coordinator.get('/api/coordinator/referrals?coordinatorId=other').expect(400);
  const attributed=(await admin.get('/api/admin/coordinators/'+coordinatorApplicationId+'/referrals').expect(200)).body.data;
  assert.equal(attributed.total,1);
  assert.equal(attributed.items[0].student.email,account(2).email);
  assert.equal(joined.financials.earnedPaise,0);
  await write(student.post('/api/auth/login')).send(authInput(2)).expect(200);
  await write(other.post('/api/auth/login')).send(authInput(3)).expect(200);
  await student.get('/api/admin/users').expect(403);
  await student.get('/api/coordinator/referrals').expect(403);
  await write(admin.post('/api/admin/domains')).attach('tasks',Buffer.from('A text file'),'tasks.txt').expect(415);
  await write(admin.post('/api/admin/domains'))
    .field('domainName','Test Domain').field('domainCode','TD').field('category','Testing').field('description','A valid domain description')
    .field('totalTasks','4').field('minimumRequiredTasks','3').field('status','active')
    .attach('image',Buffer.from([137,80,78,71,13,10,26,10]),'image.png')
    .attach('tasks',Buffer.from('A text file with a misleading name'),'tasks.pdf').expect(415);
  await write(student.patch('/api/student/profile')).send({fullName:'Maya Kumar',role:'admin'}).expect(400);
  assert.equal(await models.policies.countDocuments(),4);
  await write(other.post('/api/auth/change-password')).send({currentPassword:initialPassword,password:newPassword}).expect(200);
  await other.get('/api/auth/me').expect(401);
  await write(other.post('/api/auth/login')).send(authInput(3,newPassword)).expect(200);
  const email=account(3).email;
  await write(other.post('/api/auth/password-reset/otp')).send({email}).expect(200);
  const code=await latestOtp(email,'Reset your DInterns password');
  const wrong=code==='999999'?'000000':'999999';
  await write(other.post('/api/auth/password-reset')).send({email,code:wrong,password:initialPassword}).expect(400);
  await write(other.post('/api/auth/password-reset')).send({email,code,password:initialPassword}).expect(200);
  await other.get('/api/auth/me').expect(401);
  await write(other.post('/api/auth/password-reset')).send({email,code,password:newPassword}).expect(400);
  await write(other.post('/api/auth/login')).send(authInput(3)).expect(200);
  const resetPath='/api/auth/change-password/';
  await write(api.post(resetPath+'otp')).send({}).expect(401);
  await write(other.post(resetPath+'otp')).send({email:account(2).email}).expect(400);
  await write(other.post(resetPath+'otp')).send({}).expect(200);
  const profileCode=await latestOtp(email,'Reset your DInterns password');
  await write(other.post(resetPath+'otp')).send({}).expect(429);
  await write(other.post(resetPath+'verify')).send({code:profileCode==='111111'?'222222':'111111'}).expect(400);
  const token=(await write(other.post(resetPath+'verify')).send({code:profileCode}).expect(200)).body.data.token;
  await write(other.post(resetPath+'verify')).send({code:profileCode}).expect(400);
  const secondLogin=supertest.agent(createApp());
  await write(secondLogin.post('/api/auth/login')).send(authInput(3)).expect(200);
  await write(secondLogin.post(resetPath+'reset')).send({token,password:newPassword}).expect(400);
  await write(other.post(resetPath+'reset')).send({token,password:'invalid'}).expect(400);
  await write(other.post(resetPath+'reset')).send({token,password:newPassword}).expect(200);
  await secondLogin.get('/api/auth/me').expect(401);
  await other.get('/api/auth/me').expect(401);
  await write(other.post('/api/auth/login')).send(authInput(3,newPassword)).expect(200);
  await write(other.post(resetPath+'reset')).send({token,password:initialPassword}).expect(400);
  await write(other.post('/api/auth/change-password')).send({currentPassword:newPassword,password:initialPassword}).expect(200);
  await write(other.post('/api/auth/login')).send(authInput(3)).expect(200);
  const otherUser=await models.users.findOne({email:account(3).email});
  await models.sessions.updateMany({userId:otherUser!._id},{$set:{expiresAt:new Date(0)}});
  await other.get('/api/auth/me').expect(401);
  await write(other.post('/api/auth/login')).send(authInput(3)).expect(200);
  await write(other.post('/api/auth/logout')).expect(200);
  await other.get('/api/auth/me').expect(401);
  await write(other.post('/api/auth/login')).send(authInput(3)).expect(200);
  assert.equal((await admin.get('/api/auth/me')).body.data.role,'admin');
});
test('student and admin lifecycle, protected documents, verified payments and certificate revocation',async()=>{
  const domain=await models.domains.create({domainName:'Frontend Development',domainCode:'FD',category:'Development',description:'Build practical frontend projects.',durationWeeks:4,totalTasks:4,minimumRequiredTasks:2,version:1,status:'active'});
  await models.domains.collection.updateOne({_id:domain._id},{$set:{closesAt:new Date('2000-01-01')}});
  const version=await models.domainVersions.create({domainId:domain._id,version:1,taskPdfPublicId:'test.pdf'});
  await models.domains.updateOne({_id:domain._id},{$set:{currentVersion:version._id}});
  domainId=String(domain._id);
  assert.equal((await api.get('/api/internships').expect(200)).body.data.length,1);
  const application={fullName:account(2).fullName,email:account(2).email,gender:'Prefer not to say',college:'Sample College',course:'Computer Science',courseYear:'2',domainId};
  const applied=await write(student.post('/api/student/applications')).send(application).expect(201);
  const {_id,studentInternshipId}=applied.body.data;
  assert.equal((await models.enrollments.findById(_id))?.minimumRequiredTasks,3);
  await models.enrollments.updateOne({_id},{$set:{minimumRequiredTasks:2}});
  await models.prepareTaskMinimum();
  assert.equal((await models.domains.findById(domainId))?.minimumRequiredTasks,3);
  assert.equal((await models.enrollments.findById(_id))?.minimumRequiredTasks,3);
  const initialProfile=(await student.get('/api/student/profile').expect(200)).body.data;
  assert.equal(initialProfile.college,application.college);
  const details={college:'New College',branch:'Software Engineering',course:'BTech',courseYear:'3rd year',
    github:'https://github.com/example',linkedin:'https://www.linkedin.com/in/example',website:''};
  const edit={fullName:initialProfile.fullName,details};
  await write(student.patch('/api/student/profile')).send({...edit,details:{...details,linkedin:'not-a-link'}}).expect(400);
  await write(student.patch('/api/student/profile')).send({...edit,details:{...details,github:'https://github.com.invalid/example'}}).expect(400);
  await write(student.patch('/api/student/profile')).send({...edit,details:{...details,website:'javascript:alert(1)'}}).expect(400);
  await write(student.patch('/api/student/profile')).send(edit).expect(200);
  const saved=(await student.get('/api/student/profile').expect(200)).body.data;
  for(const [key,val] of Object.entries(details))assert.equal(saved[key],val);
  assert.equal((await student.get('/api/student/dashboard/learning').expect(200)).body.data.college,details.college);
  assert.equal((await models.enrollments.findById(_id))?.applicationDetails.college,application.college);
  assert.equal((await other.get('/api/student/profile').expect(200)).body.data.github,'');
  await write(student.patch('/api/student/profile')).send({...edit,details:{...details,github:'',college:''}}).expect(200);
  assert.equal((await student.get('/api/student/profile').expect(200)).body.data.college,'');
  const path='/api/student/enrollments/'+_id;
  assert.equal(applied.body.data.startDate,undefined);
  assert.equal(applied.body.data.deadlineAt,undefined);
  assert.equal(applied.body.data.durationMonths,1);
  await write(student.post('/api/student/applications')).send(application).expect(409);
  const rejected=await write(other.post('/api/student/applications')).send({...application,fullName:account(3).fullName,email:account(3).email}).expect(201);
  await write(admin.post('/api/admin/applications/'+rejected.body.data._id+'/reject')).send({reason:'Please include a current course.',reapply:true}).expect(200);
  await other.get(path).expect(404);
  await write(student.post(path+'/accept-rules')).send({accepted:true,version:(await api.get('/api/settings/public')).body.data.rulesVersion}).expect(409);
  await student.get(path+'/offer-letter').set('X-DInterns','web').expect(409);
  await write(admin.post('/api/admin/applications/'+_id+'/approve')).send({}).expect(200);
  const approved=(await student.get(path).expect(200)).body.data;
  const approvalTime=new Date(approved.approvedAt),term=workflow.internshipTerm(approvalTime);
  assert.equal(approved.startDate,term.startDate.toISOString());
  assert.equal(approved.endDate,term.endDate.toISOString());
  assert.equal(approved.deadlineAt,internshipLifecycle.internshipDeadline(approvalTime).toISOString());
  await write(admin.post('/api/admin/applications/'+_id+'/approve')).send({}).expect(409);
  await write(student.post(path+'/accept-rules')).send({accepted:true,version:(await api.get('/api/settings/public')).body.data.rulesVersion}).expect(200);
  await student.get(path+'/tasks').set('X-DInterns','web').expect(409);
  assert.equal((await student.get(path).expect(200)).body.data.offerLetterUnlocked,false);
  await student.get(path+'/offer-letter').set('X-DInterns','web').expect(409);
  await student.get(path+'/offer-letter?view=1').set('X-DInterns','web').expect(409);
  await write(api.post('/api/student/telegram-click')).send({}).expect(401);
  await write(student.post('/api/student/telegram-click')).send({}).expect(200);
  await write(student.post('/api/student/telegram-click')).send({}).expect(200);
  assert.equal((await student.get(path).expect(200)).body.data.offerLetterUnlocked,true);
  const offer=await student.get(path+'/offer-letter').set('X-DInterns','web').expect('Content-Type',/application\/pdf/).expect(200);
  await other.get(path+'/offer-letter').set('X-DInterns','web').expect(404);
  assert.match(offer.headers['cache-control'],/no-store/);
  assert.equal(await models.offerLetters.countDocuments({enrollmentId:_id}),1);
  await student.get(path+'/recommendation-letter').set('X-DInterns','web').expect(404);
  await write(admin.patch('/api/admin/applications/'+_id+'/dates')).send({startDate:'2026-12-03'}).expect(404);
  const originalFetch=globalThis.fetch;
  const fetchedTasks:string[]=[];
  let status='failed',amount=9900;
  const gatewayPayment=()=>({id:'pay_known',order_id:'order_test',amount,currency:'INR',status,amount_refunded:status==='refunded'?9900:0});
  globalThis.fetch=async(input,options)=>{
    const url=String(input);
    if(url.startsWith('https://api.cloudinary.com/')){
      fetchedTasks.push(new URL(url).searchParams.get('public_id')??'');
      return new Response(offer.body,{headers:{'Content-Type':'application/pdf'}});
    }
    if(url.includes('/orders?'))return Response.json({items:[]});
    if(url.endsWith('/orders')&&options?.method==='POST'){
      const orderAmount=JSON.parse(String(options.body)).amount;
      if(orderAmount===1900)return Response.json({id:'order_dateedit',amount:1900,currency:'INR'});
      assert.equal(orderAmount,9900);
      return Response.json({id:'order_test',amount:9900,currency:'INR'});
    }
    if(url.endsWith('/orders/order_test/payments'))return Response.json({items:[gatewayPayment()]});
    if(url.endsWith('/payments/pay_known'))return Response.json(gatewayPayment());
    if(url.endsWith('/payments/pay_dateedit'))return Response.json({id:'pay_dateedit',order_id:'order_dateedit',amount:1900,currency:'INR',status:'captured'});
    return originalFetch(input,options);
  };
  try{
    const latestVersion=await models.domainVersions.create({domainId:domain._id,version:2,taskPdfPublicId:'current.pdf'});
    await models.domains.updateOne({_id:domain._id},{$set:{version:2,currentVersion:latestVersion._id}});
    const adminTasks='/api/admin/domains/'+domain._id+'/tasks?view=1';
    await student.get(adminTasks).expect(403);
    await api.get(adminTasks).expect(401);
    await admin.get(adminTasks).expect('Content-Type',/application\/pdf/).expect('Cache-Control',/no-store/)
      .expect('Content-Disposition','inline; filename="DInterns-Tasks-v2.pdf"').expect(200);
    await student.get(path+'/tasks').set('X-DInterns','web').expect(200);
    assert.deepEqual(fetchedTasks,['current.pdf','test.pdf']);
    const submitted={certificateName:account(2).fullName,confirmed:true,taskLinks:['https://student.github.io/projects/task1','http://example.com/student/task2','https://example.com/student/task3'],linkedinPostLink:'https://lnkd.in/example'};
    await write(student.post('/api/payments/create-order')).send({enrollmentId:_id}).expect(409);
    await write(student.post(path+'/submissions')).send({...submitted,taskLinks:submitted.taskLinks.slice(0,2)}).expect(400);
    await write(student.post(path+'/submissions')).send({...submitted,taskLinks:[submitted.taskLinks[0],submitted.taskLinks[0],submitted.taskLinks[1]]}).expect(400);
    await write(student.post(path+'/submissions')).send({...submitted,linkedinPostLink:'mailto:student@example.com'}).expect(400);
    const first=(await write(student.post(path+'/submissions')).send(submitted).expect(201)).body.data;
    assert.equal(await models.payments.countDocuments({enrollmentId:_id}),0);
    assert.equal(first.paymentReceipt,undefined);
    assert.deepEqual(first.taskLinks,submitted.taskLinks);
    assert.equal(first.linkedinPostLink,submitted.linkedinPostLink);
    await write(student.post('/api/payments/create-order')).send({enrollmentId:_id}).expect(409);
    await write(student.post(path+'/review')).send({rating:5,experience:'Waiting for approval.'}).expect(409);
    await write(student.post('/api/student/site-review')).send({rating:5,text:'This review is too early.'}).expect(409);
    await write(student.post(path+'/submissions')).send(submitted).expect(409);
    const feedback={feedback:'Review the first repository.',tasks:['Needs Improvement','Accepted','Accepted']};
    await write(admin.post('/api/admin/submissions/'+first._id+'/review')).send({decision:'approved',performance:'Good',...feedback}).expect(400);
    await write(admin.post('/api/admin/submissions/'+first._id+'/review')).send({decision:'revision',...feedback}).expect(200);
    const second=await write(student.post(path+'/submissions')).send(submitted).expect(201);
    await models.enrollments.updateOne({_id},{$set:{deadlineAt:new Date(Date.now()-60_000)}});
    assert.equal((await student.get(path).expect(200)).body.data.internshipStatus,workflow.stages.reviewing);
    assert.equal(second.body.data.paymentReceipt,undefined);
    const approvedReview={decision:'approved',feedback:'All three repositories meet the criteria.',tasks:['Accepted','Accepted','Accepted']};
    const reviewPath='/api/admin/submissions/'+second.body.data._id+'/review';
    await write(admin.post(reviewPath)).send(approvedReview).expect(400);
    await write(admin.post(reviewPath)).send({...approvedReview,performance:'Approved'}).expect(400);
    await write(admin.post(reviewPath)).send({...approvedReview,performance:'Excellent'}).expect(200);
    await internshipLifecycle.runInternshipSweep(new Date(),async()=>false);
    assert.equal((await models.enrollments.findById(_id))?.internshipStatus,workflow.stages.payment);
    await student.get(path+'/certificate').set('X-DInterns','web').expect(404);
    const order=(await write(student.post('/api/payments/create-order')).send({enrollmentId:_id}).expect(200)).body.data;
    assert.equal(order.orderId,'order_test');
    assert.equal(order.amountInPaise,9900);
    const checkout={paymentId:order._id,razorpay_order_id:'order_test',razorpay_payment_id:'pay_known',razorpay_signature:sign(process.env.RAZORPAY_KEY_SECRET!,'order_test|pay_known')};
    await write(student.post('/api/payments/verify')).send({...checkout,razorpay_signature:'0'.repeat(64)}).expect(400);
    await write(other.post('/api/payments/verify')).send(checkout).expect(404);
    await write(student.post('/api/payments/verify')).send(checkout).expect(200);
    assert.equal((await student.get('/api/payments/'+order._id+'/status')).body.data.status,'failed');
    assert.equal(await models.certificates.countDocuments({enrollmentId:_id}),0);
    status='captured';amount=9800;
    await write(student.post('/api/payments/verify')).send(checkout).expect(409);
    amount=9900;
    const event=JSON.stringify({event:'payment.captured',payload:{payment:{entity:{id:'pay_known'}}}});
    await api.post('/api/payments/webhook').set('Content-Type','application/json').set('X-Razorpay-Signature',sign(secret,event)).send(event).expect(200);
    await api.post('/api/payments/webhook').set('Content-Type','application/json').set('X-Razorpay-Signature',sign(secret,event)).send(event).expect(200);
    assert.equal(await models.paymentEvents.countDocuments({eventId:'gateway:pay_known:captured:0'}),1);
    assert.equal(await models.certificates.countDocuments({enrollmentId:_id,status:'issued'}),1);
    assert.equal((await models.enrollments.findById(_id))?.internshipStatus,workflow.stages.review);
    assert.equal((await models.submissions.findById(second.body.data._id))?.paymentReceipt.amountInPaise,9900);
    assert.equal((await models.evaluations.findOne({submissionId:second.body.data._id}))?.performance,'Excellent');
    assert.equal(await models.submissions.countDocuments({enrollmentId:_id}),2);
    const priorTerm=workflow.internshipTerm(new Date('2000-01-31T00:00:00Z'));
    assert.equal(priorTerm.endDate.toISOString(),'2000-02-29T00:00:00.000Z');
    assert.ok(term.endDate.getTime()>Date.now(),'The internship end date is still in the future');
    assert.equal((await student.get('/api/student/dashboard').expect(200)).body.data.stats.completed,0);
    const rewardBefore=(await coordinator.get('/api/coordinator').expect(200)).body.data;
    assert.equal(rewardBefore.rewards,1);
    const stages=(await coordinator.get('/api/coordinator/referrals').expect(200)).body.data.items[0].internships;
    assert.ok(stages.some((row:{domainName:string;stage:string})=>row.domainName&&row.stage));
    assert.equal(rewardBefore.financials.earnedPaise,990);
    assert.equal(await models.referralRewards.countDocuments(),1);
    const payoutPath='/api/admin/coordinators/'+coordinatorApplicationId+'/payout';
    const qrPath='/api/admin/coordinators/'+coordinatorApplicationId+'/payout-qr';
    const payoutInput={upiId:'coordinator@bank',amountPaise:990,reference:'test-upi-transfer'};
    assert.equal(rewardBefore.payoutUnlocked,false);
    assert.match(rewardBefore.telegramUrl,/^https:\/\/t\.me\/\+/);
    await write(student.post('/api/coordinator/telegram-click')).send({}).expect(403);
    await student.get('/api/coordinator').expect(403);
    await models.coordinatorApplications.updateOne({_id:coordinatorApplicationId},{$set:{upiId:payoutInput.upiId}});
    await admin.get(qrPath).expect(409);
    await write(admin.post(payoutPath)).send(payoutInput).expect(409);
    await write(coordinator.patch('/api/coordinator/upi')).send({upiId:'invalid'}).expect(400);
    await write(coordinator.patch('/api/coordinator/upi')).send({upiId:payoutInput.upiId}).expect(409);
    await write(coordinator.post('/api/coordinator/telegram-click')).send({}).expect(200);
    await write(coordinator.post('/api/coordinator/telegram-click')).send({}).expect(200);
    assert.equal((await coordinator.get('/api/coordinator').expect(200)).body.data.payoutUnlocked,true);
    await write(coordinator.patch('/api/coordinator/upi')).send({upiId:payoutInput.upiId}).expect(200);
    await coordinator.get(qrPath).expect(403);
    const istDay=new Date(Date.now()+330*60000).getUTCDate();
    const setPayDay=(payoutDay:number)=>write(admin.patch('/api/admin/coordinator-commission')).send({payoutDay,rows:[]}).expect(200);
    await setPayDay(istDay===1?2:1);
    await admin.get(qrPath).expect(409);
    await write(admin.post(payoutPath)).send(payoutInput).expect(409);
    await setPayDay(istDay);
    const payoutQr=(await admin.get(qrPath).expect(200)).body.data;
    assert.match(payoutQr.qr,/^data:image\/png;base64,/);
    assert.equal(payoutQr.upiId,payoutInput.upiId);
    assert.equal(payoutQr.amountPaise,payoutInput.amountPaise);
    assert.equal(payoutQr.testMode,true);
    await write(admin.post(payoutPath)).send(payoutInput).expect(201);
    await write(admin.post(payoutPath)).send(payoutInput).expect(409);
    const reports=(await admin.get('/api/admin/coordinators/'+coordinatorApplicationId+'/payouts').expect(200)).body.data;
    assert.equal(reports[0].upiId,payoutInput.upiId);
    assert.equal(reports[0].amountPaise,990);
    const popup=(await coordinator.get('/api/notifications/pending-popup').expect(200)).body.data;
    assert.equal(popup.title,'Test payout recorded');
    assert.equal((await coordinator.get('/api/coordinator').expect(200)).body.data.balancePaise,0);
    await write(admin.patch('/api/admin/coordinator-commission')).send({payoutDay:18,rows:[
      {product:'internship',label:'Internship Certificate',originalPaise:9900,taxPercent:0,commissionPercent:15},
      {product:'skill',label:'Skill Exam Certificate',originalPaise:2900,taxPercent:10,commissionPercent:10},
      {product:'virtual-lab',label:'Virtual Lab Senior Access',originalPaise:4900,taxPercent:20,commissionPercent:15},
    ]}).expect(200);
    const prior=(await coordinator.get('/api/coordinator?month='+rewardBefore.currentMonth).expect(200)).body.data;
    assert.equal(prior.commission.rows[0].commissionPaise,1485);
    assert.equal(prior.commission.rows[2].commissionPaise,588);
    assert.equal(prior.commission.payoutDay,18);
    assert.equal(prior.financials.paidPaise,990);
    await api.get('/api/coordinator-policy').expect(200).expect(({body})=>assert.equal(body.data.rows[1].commissionPaise,261));
    assert.equal((await student.get(path)).body.data.internshipStatus,workflow.stages.review);
    await write(student.post('/api/payments/create-order')).send({enrollmentId:_id}).expect(409);
    await student.get(path+'/certificate').set('X-DInterns','web').expect(200);
    await student.get(path+'/recommendation-letter').set('X-DInterns','web').expect(404);
    const programReview={rating:1,experience:'The project directions were unclear.'};
    await write(student.post(path+'/review')).send(programReview).expect(409);
    await write(student.post('/api/student/site-review')).send({rating:2,text:'The dashboard was easy to use.',suggestions:'Private feedback only'}).expect(201);
    await student.get(path+'/recommendation-letter').set('X-DInterns','web').expect(404);
    await write(student.post(path+'/review')).send(programReview).expect(201);
    const linkedInternshipId=await certificateVerificationId(student.get(path+'/certificate'),studentInternshipId,3);
    await other.get(path+'/certificate').set('X-DInterns','web').expect(404);
    await student.get(path+'/recommendation-letter').expect(403);
    await other.get(path+'/recommendation-letter').set('X-DInterns','web').expect(404);
    await student.get(path+'/recommendation-letter?view=1').set('X-DInterns','web').expect('Content-Type',/application\/pdf/)
      .expect('Content-Disposition',/^inline; filename="DInterns-Letter-of-Recommendation\.pdf"$/).expect(200);
    assert.equal((await models.enrollments.findById(_id))?.internshipStatus,workflow.stages.available);
    const verified=await write(api.post('/api/certificates/verify')).send({id:linkedInternshipId}).expect(200);
    assert.equal(verified.body.data.status,'issued');
    assert.equal(verified.body.data.email,undefined);
    await write(api.post('/api/certificates/verify')).send({id:'DI/ZZ/999999'}).expect(200).expect({data:{status:'invalid'}});
    await write(other.patch(path+'/certificate/name')).send({candidateName:'Another Student'}).expect(404);
    await write(student.patch(path+'/certificate/name')).send({candidateName:account(2).fullName}).expect(200,{data:{updated:false}});
    assert.equal((await student.get(path)).body.data.nameEditUsed,false);
    await write(student.patch(path+'/certificate/name')).send({candidateName:'Maya Sharma'}).expect(200,{data:{updated:true}});
    assert.equal((await student.get(path)).body.data.nameEditUsed,true);
    await write(student.patch(path+'/certificate/name')).send({candidateName:'Maya Mittal'}).expect(409);
    const afterNameEdit=await models.certificates.findOne({enrollmentId:_id}).orFail();
    assert.ok(afterNameEdit.studentNameEditedAt);
    await models.certificates.updateOne({_id:afterNameEdit._id},{$unset:{studentNameEditedAt:1}});
    assert.equal((await student.get(path)).body.data.nameEditUsed,true);
    await write(student.patch(path+'/certificate/name')).send({candidateName:'Maya Mittal'}).expect(409);
    await models.certificates.updateOne({_id:afterNameEdit._id},{$set:{studentNameEditedAt:afterNameEdit.studentNameEditedAt}});
    assert.equal((await write(api.post('/api/certificates/verify')).send({id:studentInternshipId}).expect(200)).body.data.candidateName,'Maya Sharma');
    const correction={enrollmentId:_id,startDate:'2024-02-29',endDate:'2024-03-31'};
    await write(student.post('/api/payments/date-edit/order')).send({...correction,startDate:'2024-02-28'}).expect(400);
    await write(other.post('/api/payments/date-edit/order')).send(correction).expect(404);
    const editOrder=(await write(student.post('/api/payments/date-edit/order')).send(correction).expect(200)).body.data;
    assert.equal(editOrder.amountInPaise,1900);
    assert.equal((await student.get(path)).body.data.certificate.startDate,term.startDate.toISOString());
    const editCallback={paymentId:editOrder._id,razorpay_order_id:'order_dateedit',razorpay_payment_id:'pay_dateedit',razorpay_signature:sign(process.env.RAZORPAY_KEY_SECRET!,'order_dateedit|pay_dateedit')};
    await write(student.post('/api/payments/date-edit/verify')).send({...editCallback,razorpay_signature:'0'.repeat(64)}).expect(400);
    const editEvent=JSON.stringify({event:'payment.captured',payload:{payment:{entity:{id:'pay_dateedit'}}}});
    await api.post('/api/payments/webhook').set('Content-Type','application/json').set('X-Razorpay-Signature',sign(secret,editEvent)).send(editEvent).expect(200);
    await write(student.post('/api/payments/date-edit/verify')).send(editCallback).expect(200);
    const edited=(await write(api.post('/api/certificates/verify')).send({id:studentInternshipId}).expect(200)).body.data;
    assert.equal(edited.candidateName,'Maya Sharma');
    assert.equal(edited.startDate,'2024-02-29T00:00:00.000Z');
    assert.equal(edited.endDate,'2024-03-31T00:00:00.000Z');
    assert.equal(edited.issueDate,edited.endDate);
    assert.equal((await models.offerLetters.findOne({enrollmentId:_id}))?.issueDate.toISOString(),edited.startDate);
    assert.equal((await models.certificateVersions.findOne({enrollmentId:_id,documentVersion:3}))?.issueDate.toISOString(),edited.endDate);
    assert.equal(await models.certificateVersions.countDocuments({enrollmentId:_id}),2);
    assert.equal((await models.certificateVersions.findOne({enrollmentId:_id,documentVersion:3}))?.performance,'Excellent');
    await student.get(path+'/certificate').set('X-DInterns','web').expect('Content-Type',/application\/pdf/).expect(200);
    await student.get(path+'/offer-letter').set('X-DInterns','web').expect('Content-Type',/application\/pdf/).expect(200);
    await student.get(path+'/recommendation-letter').set('X-DInterns','web').expect('Content-Type',/application\/pdf/).expect(200);
    assert.equal((await models.enrollments.findById(_id))?.internshipStatus,workflow.stages.complete);
    assert.equal((await student.get('/api/student/dashboard').expect(200)).body.data.stats.completed,1);
    const dashboard=(await student.get('/api/student/dashboard/learning').expect(200)).body.data;
    assert.ok(dashboard.credentials.some((c:any)=>c.id===studentInternshipId&&c.ref===String(_id)));
    assert.ok(dashboard.rows.every((r:any)=>!r.applicationDetails&&!r.submissionDraft));
    const identity=(await student.get('/api/student/dashboard/card').expect(200)).body.data;
    assert.ok(identity.qr.startsWith('data:image/png'));
    const lookup='/api'+new URL(identity.url).pathname;
    const result=(await api.get(lookup).expect(200)).body.data;
    assert.equal(result.status,'intern');
    assert.equal(result.code,dashboard.studentCode);
    assert.deepEqual(Object.keys(result).sort(),['code','fullName','joined','status']);
    await api.get(lookup+'x').expect(200).expect({data:{status:'unavailable'}});
    const otherId=(await other.get('/api/student/dashboard/card').expect(200)).body.data;
    assert.equal((await api.get('/api'+new URL(otherId.url).pathname)).body.data.status,'student');
    const stranger=(await other.get('/api/student/dashboard/learning').expect(200)).body.data;
    assert.ok(!stranger.credentials.some((c:any)=>c.id===studentInternshipId));
    const certificate=await models.certificates.findOne({certificateId:studentInternshipId});
    await write(admin.post('/api/admin/certificates/'+certificate!._id+'/revoke')).send({reason:'Correction requested.'}).expect(200);
    await student.get(path+'/recommendation-letter').set('X-DInterns','web').expect(404);
    await write(api.post('/api/certificates/verify')).send({id:studentInternshipId}).expect(200).expect({data:{status:'revoked'}});
    assert.ok(!(await student.get('/api/student/dashboard/learning').expect(200)).body.data.credentials.some((c:any)=>c.id===studentInternshipId));
    const reissuePath='/api/admin/certificates/'+certificate!._id+'/reissue';
    const reissue={reason:'Corrected internship details.',candidateName:'Maya Mittal',domainName:'Applied Python',startDate:'2025-01-04',endDate:'2025-02-10',issueDate:'2025-02-15',performance:'Good',offerIssueDate:'2025-01-02',recommendationIssueDate:'2025-02-18',documentVersion:3};
    await write(admin.post(reissuePath)).send({...reissue,endDate:'2025-01-01'}).expect(400);
    await write(admin.post(reissuePath)).send({...reissue,performance:'Approved'}).expect(400);
    await write(admin.post(reissuePath)).send(reissue).expect(200);
    await write(admin.post(reissuePath)).send(reissue).expect(409);
    const reissued=(await write(api.post('/api/certificates/verify')).send({id:linkedInternshipId}).expect(200)).body.data;
    assert.equal(reissued.candidateName,'Maya Mittal');
    assert.equal(reissued.domainName,'Applied Python');
    assert.equal(reissued.certificateId,studentInternshipId);
    assert.equal(reissued.startDate,'2025-01-04T00:00:00.000Z');
    assert.equal(reissued.endDate,'2025-02-10T00:00:00.000Z');
    assert.equal(reissued.issueDate,'2025-02-15T00:00:00.000Z');
    const correctedOffer=await models.offerLetters.findOne({enrollmentId:_id}).orFail();
    assert.equal(correctedOffer.candidateName,reissued.candidateName);
    assert.equal(correctedOffer.domainName,reissued.domainName);
    assert.equal(correctedOffer.issueDate.toISOString(),'2025-01-02T00:00:00.000Z');
    assert.equal(await models.certificateVersions.countDocuments({enrollmentId:_id}),2);
    assert.equal((await models.certificateVersions.findOne({enrollmentId:_id,documentVersion:3}))?.candidateName,'Maya Sharma');
    assert.equal((await models.certificateVersions.findOne({enrollmentId:_id,documentVersion:4}))?.domainName,'Applied Python');
    assert.equal((await models.certificateVersions.findOne({enrollmentId:_id,documentVersion:4}))?.issueDate.toISOString(),reissued.issueDate);
    assert.equal((await models.certificates.findById(certificate!._id))?.studentNameEditedAt?.toISOString(),afterNameEdit.studentNameEditedAt.toISOString());
    await write(student.patch(path+'/certificate/name')).send({candidateName:'Maya Sharma'}).expect(409);
    await certificateVerificationId(student.get(path+'/certificate'),studentInternshipId,3);
    await student.get(path+'/recommendation-letter').set('X-DInterns','web').expect('Content-Type',/application\/pdf/).expect(200);
    assert.equal((await models.certificates.findById(certificate!._id))?.performance,'Good');
    const ratingPath='/api/admin/submissions/'+second.body.data._id+'/performance';
    await write(admin.patch(ratingPath)).send({performance:'Good'}).expect(409);
    await models.certificates.updateOne({_id:certificate!._id},{$unset:{performance:1}});
    await models.submissions.updateOne({_id:second.body.data._id},{$unset:{performance:1}});
    await write(admin.patch(ratingPath)).send({performance:'Good'}).expect(200);
    assert.equal((await models.certificates.findById(certificate!._id))?.performance,'Good');
    assert.equal((await models.certificateVersions.findOne({enrollmentId:_id,documentVersion:5}))?.performance,'Good');
    await write(other.post(path+'/certificate/reissue')).expect(404);
    const issued=(await write(student.post(path+'/certificate/reissue')).expect(200)).body.data.issueDate;
    assert.notEqual(issued,reissued.issueDate);
    await write(student.post(path+'/certificate/reissue')).expect(200);
    const renewed=await models.certificates.findById(certificate!._id).orFail();
    assert.equal(renewed.documentVersion,6);
    const {cleanCertificateHistory}=await import('../src/certificate-history.js');
    const versions=await models.certificateVersions.find({enrollmentId:_id}).sort({documentVersion:1}).lean();
    assert.deepEqual(versions.map(v=>v.documentVersion),[5,6]);
    assert.equal(versions[1].replacedAt,undefined);
    const expiry=versions[0].replacedAt.getTime()+15*86400000;
    await cleanCertificateHistory(new Date(expiry-1));
    assert.equal(await models.certificateVersions.countDocuments({enrollmentId:_id}),2);
    await cleanCertificateHistory(new Date(expiry));
    assert.deepEqual(await models.certificateVersions.distinct('documentVersion',{enrollmentId:_id}),[6]);
    assert.equal(renewed.certificateId,studentInternshipId);
    assert.equal(renewed.issueDate.toISOString(),issued);
    assert.equal(renewed.endDate.toISOString(),reissued.endDate);
    assert.equal(renewed.recommendationIssueDate.toISOString(),'2025-02-18T00:00:00.000Z');
    await write(student.post(path+'/recommendation-letter/reissue')).expect(200);
    assert.equal((await models.certificates.findById(renewed._id)).recommendationIssueDate.toISOString(),issued);
    await write(student.post(path+'/offer-letter/reissue')).expect(200);
    assert.equal((await models.offerLetters.findOne({enrollmentId:_id})).issueDate.toISOString(),issued);
    assert.equal((await api.get('/api/reviews/public')).body.data.total,0);
    const program=await models.reviews.findOne({enrollmentId:_id});
    const site=await models.siteReviews.findOne({userId:program?.userId});
    for(const record of [site,program]){
      assert.equal(record?.adminManaged,true);
      assert.equal(record?.consent,undefined);
      assert.equal(record?.moderation,'pending');
    }
    const legacy=await models.siteReviews.create({userId:new mongoose.Types.ObjectId(),consent:false,moderation:'pending',displayName:'Alice Jones',rating:4,text:'Alice here. Great course! alice@example.org'});
    await write(admin.patch('/api/admin/reviews/'+legacy._id+'/moderation')).send({moderation:'approved'}).expect(409);
    const moderateLegacy=()=>write(admin.patch('/api/admin/reviews/'+legacy._id+'/moderation'));
    for(const excerpt of ['Alice here.','Great course! alice@example.org','Edited content']){
      await moderateLegacy().send({moderation:'anonymous',excerpt,checked:true}).expect(400);
    }
    await moderateLegacy().send({moderation:'anonymous',excerpt:'Great course!',checked:true}).expect(200);
    const anon=(await api.get('/api/reviews/public').expect(200)).body.data.items[0];
    assert.notEqual(anon._id,String(legacy._id));
    assert.deepEqual(anon,{_id:anon._id,displayName:'Anonymous student',text:'Great course!',rating:4,verified:true});
    assert.equal((await models.siteReviews.findById(legacy._id))?.consent,false);
    await moderateLegacy().send({moderation:'hidden'}).expect(200);
    assert.equal((await api.get('/api/reviews/public')).body.data.total,0);
    await models.siteReviews.deleteOne({_id:legacy._id});
    await write(admin.patch('/api/admin/reviews/'+program?._id+'/moderation')).send({moderation:'approved'}).expect(200);
    await write(admin.patch('/api/admin/reviews/'+site?._id+'/moderation')).send({moderation:'approved'}).expect(200);
    await api.get('/api/reviews/public').expect(200).expect(({body})=>assert.equal(body.data.total,1));
    await write(admin.patch('/api/admin/reviews/'+site?._id+'/moderation')).send({moderation:'hidden'}).expect(200);
    assert.equal((await api.get('/api/reviews/public')).body.data.total,0);
    await write(admin.patch('/api/admin/reviews/'+site?._id+'/moderation')).send({moderation:'approved'}).expect(200);
    assert.equal((await api.get('/api/reviews/public')).body.data.items[0].suggestions,undefined);
    const reviewVisibility={signatory:'DInterns Coordinator',showPublicReviews:false};
    await write(student.patch('/api/admin/settings')).send(reviewVisibility).expect(403);
    await write(admin.patch('/api/admin/settings')).send({...reviewVisibility,siteVersion:'<script>'}).expect(400);
    await write(admin.patch('/api/admin/settings')).send({...reviewVisibility,siteVersion:'v1.2.3'}).expect(200);
    await write(admin.patch('/api/admin/settings')).send(reviewVisibility).expect(200);
    assert.equal((await api.get('/api/settings/public').expect(200)).body.data.siteVersion,'1.2.3');
    assert.equal((await admin.get('/api/admin/settings').expect(200)).body.data.siteVersion,'1.2.3');
    await write(admin.patch('/api/admin/settings')).send({...reviewVisibility,siteVersion:''}).expect(200);
    assert.equal((await api.get('/api/settings/public').expect(200)).body.data.siteVersion,'');
    await api.get('/api/reviews/public').expect(200,{data:{visible:false,items:[],average:0,total:0,page:1,limit:9}});
    await api.get('/api/reviews/public?kind=program').expect(200).expect(({body})=>assert.equal(body.data.total,1));
    await write(admin.patch('/api/admin/settings')).send({...reviewVisibility,showPublicReviews:true,showProgramReviews:false}).expect(200);
    await api.get('/api/reviews/public').expect(200).expect(({body})=>assert.equal(body.data.total,1));
    await api.get('/api/reviews/public?kind=program').expect(200).expect(({body})=>assert.equal(body.data.visible,false));
    await write(admin.patch('/api/admin/settings')).send({...reviewVisibility,showPublicReviews:true,showProgramReviews:true,showReviewCount:false}).expect(200);
    for(const kind of ['site','program']){
      const {body:{data}}=await api.get('/api/reviews/public?kind='+kind).expect(200);
      assert.equal(data.showReviewCount,false);
      assert.equal(data.visible,true);
      assert.equal(data.total,1);
      assert.equal(data.items.length,1);
      assert.ok(data.average>0);
    }
    await write(admin.patch('/api/admin/settings')).send({...reviewVisibility,showPublicReviews:true,showProgramReviews:true,showReviewCount:true}).expect(200);
    assert.equal((await api.get('/api/reviews/public')).body.data.showReviewCount,true);
    status='refunded';
    const refund=JSON.stringify({event:'refund.processed',payload:{refund:{entity:{payment_id:'pay_known'}}}});
    await api.post('/api/payments/webhook').set('Content-Type','application/json').set('X-Razorpay-Signature',sign(secret,refund)).send(refund).expect(200);
    await write(api.post('/api/certificates/verify')).send({id:studentInternshipId}).expect(200).expect({data:{status:'revoked'}});
    const afterRefund=(await coordinator.get('/api/coordinator').expect(200)).body.data;
    assert.equal(afterRefund.rewards,0);
    assert.equal(afterRefund.financials.reversedPaise,990);
    assert.equal(afterRefund.financials.payablePaise,0);
  }finally{globalThis.fetch=originalFetch;}
});
test('legacy certificate retention preserves name correction and current revoked versions',async()=>{
  const {cleanCertificateHistory}=await import('../src/certificate-history.js');
  const enrollmentId=new mongoose.Types.ObjectId(),now=new Date('2026-12-01');
  const live=await models.certificates.create({enrollmentId,certificateId:'HISTORY-TEST',documentVersion:3,status:'revoked'});
  try{
    await models.certificateVersions.create({enrollmentId,documentVersion:1,status:'superseded',correctionReason:'Student name correction'});
    await models.certificateVersions.create({enrollmentId,documentVersion:2,status:'revoked'});
    await models.certificateVersions.create({enrollmentId,documentVersion:3,status:'revoked',createdAt:now});
    await cleanCertificateHistory(now);
    assert.equal(await models.certificateVersions.countDocuments({enrollmentId}),2);
    assert.ok((await models.certificates.findById(live._id))?.studentNameEditedAt);
    await cleanCertificateHistory(new Date(+now+15*86400000));
    assert.deepEqual(await models.certificateVersions.distinct('documentVersion',{enrollmentId}),[3]);
    assert.equal((await models.certificates.findById(live._id))?.status,'revoked');
  }finally{
    await models.certificateVersions.deleteMany({enrollmentId});
    await models.certificates.deleteOne({_id:live._id});
  }
});

test('support and messaging remain scoped to the owning student',async()=>{
  const input={category:'Technical Issue',subject:'I need some help',description:'Please help me find task instructions.'};
  const ticket=(await write(student.post('/api/support/tickets')).send(input).expect(201)).body.data;
  await other.get('/api/support/tickets/'+ticket._id).expect(404);
  const adminTicket=(await admin.get('/api/admin/support/tickets/'+ticket._id).expect(200)).body.data;
  await other.get('/api/conversations/'+adminTicket.conversationId+'/messages').expect(404);
  await write(admin.post('/api/admin/support/tickets/'+ticket._id+'/reply')).send({content:'Please open the internship tracker.'}).expect(201);
  await write(admin.post('/api/admin/support/tickets/'+ticket._id+'/reply')).send({content:'**Contact us** for *more information*. [Help](https://example.com/help) <script>ignored</script>',sender:'info'}).expect(201);
  const chat=(await student.get('/api/conversations/'+adminTicket.conversationId+'/messages').expect(200)).body.data;
  const parts=chat.items.at(-1).parts;
  assert.ok(parts.some((part:any)=>part.bold&&part.text==='Contact us'));
  assert.ok(parts.some((part:any)=>part.italic&&part.text==='more information'));
  assert.ok(parts.some((part:any)=>part.href==='https://example.com/help'&&part.text==='Help'));
  const next=await student.get('/api/notifications').expect(200);
  const summary=(await student.get('/api/notifications?summary=1').expect(200)).body.data;
  assert.equal(summary.unread,next.body.data.unread);
  assert.equal(summary.items.length,1);
  assert.equal(summary.items[0]._id,next.body.data.items[0]._id);
  assert.equal(summary.items[0].body,undefined);
  assert.equal(summary.items[0].title,undefined);
  assert.ok(next.body.data.items.some((row:{title:string})=>row.title==='Support ticket reply'));
  await write(student.post('/api/support/tickets/'+ticket._id+'/reply')).send({content:'Thank you for your reply.'}).expect(201);
  const direct=(await write(admin.post('/api/admin/messages')).send({userId:ticket.userId,subject:'Your internship',content:'Please check the tracker.'}).expect(201)).body.data;
  const privatePopup=(await student.get('/api/notifications/pending-popup').expect(200)).body.data;
  assert.equal(privatePopup._id,direct._id);
  assert.equal(privatePopup.body,'Please check the tracker.');
  assert.equal((await other.get('/api/notifications/pending-popup').expect(200)).body.data,null);
  await write(other.patch('/api/notifications/'+direct._id+'/read')).expect(404);
  await write(student.patch('/api/notifications/'+direct._id+'/read')).expect(200);
  await write(student.post('/api/admin/announcements')).send({title:'Campus update',body:'A new internship is available.'}).expect(403);
  await write(admin.post('/api/admin/announcements')).send({title:'Campus update',body:'A new internship is available.'}).expect(201);
  for(const recipient of [student,other]){
    const popup=(await recipient.get('/api/notifications/pending-popup').expect(200)).body.data;
    assert.equal(popup.title,'Campus update');
    await write(recipient.patch('/api/notifications/'+popup._id+'/read')).expect(200);
    assert.equal((await recipient.get('/api/notifications/pending-popup').expect(200)).body.data,null);
    const history=(await recipient.get('/api/notifications').expect(200)).body.data;
    assert.ok(history.items.some((notice:{_id:string})=>notice._id===popup._id));
  }
});

test('examinations enforce published access, timers, grading and certificate payment',async()=>{
  const paper={name:'Web Fundamentals',durationMinutes:20,totalQuestions:2,passingPercentage:50,status:'draft',
    questions:[{question:'Which is a markup language?',options:['HTML','CSS'],correctIndex:0},
      {question:'Which applies styles?',options:['HTML','CSS'],correctIndex:1}]};
  await write(student.post('/api/admin/examinations')).send(paper).expect(403);
  await write(admin.post('/api/admin/examinations')).send({...paper,totalQuestions:3}).expect(400);
  const created=(await write(admin.post('/api/admin/examinations')).field('exam',JSON.stringify(paper)).expect(201)).body.data;
  const examId=created._id,examPath='/api/student/examinations/'+examId;
  await api.get('/api/examinations').expect(200).expect(({body})=>assert.equal(body.data.total,0));
  await write(student.post(examPath+'/start')).expect(404);
  await write(admin.patch('/api/admin/examinations/'+examId)).send({...paper,status:'published',revision:1}).expect(200);
  await write(admin.patch('/api/admin/examinations/'+examId)).send({...paper,revision:1}).expect(409);
  await api.get('/api/examinations').expect(200).expect(({body})=>{
    assert.equal(body.data.items[0]._id,examId);
    assert.equal(body.data.items[0].questions,undefined);
  });
  await write(student.post('/api/payments/exam/order')).send({examId}).expect(409);
  await write(api.post(examPath+'/start')).expect(401);
  const first=(await write(student.post(examPath+'/start')).expect(201)).body.data;
  assert.equal(first.questions[0].correctIndex,undefined);
  assert.equal((await write(student.post(examPath+'/start')).expect(200)).body.data._id,first._id);
  const firstPath='/api/student/examinations/attempts/'+first._id;
  await other.get(firstPath).expect(404);
  await write(student.patch(firstPath+'/answer')).send({index:0,option:1}).expect(200);
  assert.deepEqual((await student.get(firstPath).expect(200)).body.data.answers,{'0':1});
  await models.examAttempts.updateOne({_id:first._id},{$set:{deadline:new Date(Date.now()-1000)}});
  const failed=(await write(student.patch(firstPath+'/answer')).send({index:0,option:0}).expect(200)).body.data;
  assert.equal(failed.passed,false);
  assert.equal(failed.correctCount,0);

  const second=(await write(student.post(examPath+'/start')).expect(201)).body.data;
  const secondPath='/api/student/examinations/attempts/'+second._id;
  await write(admin.patch('/api/admin/examinations/'+examId)).send({...paper,status:'published',revision:2,passingPercentage:100}).expect(200);
  await write(student.patch(secondPath+'/answer')).send({index:0,option:0}).expect(200);
  const passed=(await write(student.post(secondPath+'/submit')).expect(200)).body.data;
  assert.equal(passed.passed,true);
  assert.equal(passed.correctCount,1);
  const last=(await write(student.post(examPath+'/start')).expect(201)).body.data;
  await write(student.post('/api/student/examinations/attempts/'+last._id+'/submit')).expect(200).expect(({body})=>assert.equal(body.data.passed,false));
  const progress=(await student.get('/api/student/examinations/progress?ids='+examId).expect(200)).body.data[examId];
  assert.equal(progress.passed,true);
  assert.equal(progress.attempt.passed,false);
  await student.get(examPath+'/certificate').set('X-DInterns','web').expect(404);

  const originalFetch=globalThis.fetch;
  let paymentStatus='captured',paymentAmount=2900;
  const payment=()=>({id:'pay_examtest',order_id:'order_examtest',amount:paymentAmount,currency:'INR',status:paymentStatus,amount_refunded:paymentStatus==='refunded'?2900:0});
  globalThis.fetch=async(input,options)=>{
    const requestUrl=String(input);
    if(requestUrl==='https://api.razorpay.com/v1/orders'&&options?.method==='POST'){
      assert.equal(JSON.parse(String(options.body)).amount,2900);
      return Response.json({id:'order_examtest',amount:2900,currency:'INR'});
    }
    if(requestUrl==='https://api.razorpay.com/v1/payments/pay_examtest')return Response.json(payment());
    return originalFetch(input,options);
  };
  try{
    await write(other.post('/api/payments/exam/order')).send({examId}).expect(409);
    const order=(await write(student.post('/api/payments/exam/order')).send({examId}).expect(200)).body.data;
    assert.equal(order.amountInPaise,2900);
    const callback={paymentId:order._id,razorpay_order_id:'order_examtest',razorpay_payment_id:'pay_examtest',
      razorpay_signature:sign(process.env.RAZORPAY_KEY_SECRET!,'order_examtest|pay_examtest')};
    await write(student.post('/api/payments/exam/verify')).send({...callback,razorpay_signature:'0'.repeat(64)}).expect(400);
    paymentAmount=1900;
    await write(student.post('/api/payments/exam/verify')).send(callback).expect(409);
    paymentAmount=2900;
    const capture=JSON.stringify({event:'payment.captured',payload:{payment:{entity:payment()}}});
    await api.post('/api/payments/webhook').set('Content-Type','application/json').set('X-Razorpay-Signature',sign(secret,capture)).send(capture).expect(200);
    await write(student.post('/api/payments/exam/verify')).send(callback).expect(200).expect(({body})=>assert.equal(body.data.status,'paid'));
    assert.equal(await models.examCertificates.countDocuments({examId}),1);
    assert.equal((await models.referralRewards.findOne({paymentId:order._id}))?.amountPaise,261);
    await other.get(examPath+'/certificate').set('X-DInterns','web').expect(404);
    const {certificateId}=(await student.get('/api/student/examinations/progress?ids='+examId).expect(200)).body.data[examId];
    const linkedExamId=await certificateVerificationId(student.get(examPath+'/certificate'),certificateId,4);
    const adminList='/api/admin/certificates';
    const listed=(await admin.get(adminList+'?kind=skill&q='+encodeURIComponent(certificateId)).expect(200)).body.data;
    assert.equal(listed.total,1);
    const examCertificate=listed.items[0];
    assert.equal(examCertificate.kind,'skill');
    assert.equal(examCertificate.certificateId,certificateId);
    assert.equal(examCertificate.paymentStatus,'paid');
    assert.equal((await admin.get(adminList+'?kind=internship&q='+encodeURIComponent(certificateId)).expect(200)).body.data.total,0);
    const details=(await admin.get(adminList+'/'+examCertificate._id).expect(200)).body.data;
    assert.equal(details.owner.email,account(2).email);
    assert.equal(details.programName,examCertificate.programName);
    const preview=adminList+'/'+examCertificate._id+'/pdf?view=1';
    await student.get(preview).set('X-DInterns','web').expect(403);
    await admin.get(preview).set('X-DInterns','web').expect('Content-Type',/application\/pdf/)
      .expect('Content-Disposition','inline; filename="DInterns-Examination-Certificate.pdf"').expect(200);
    assert.match(certificateId,/^DI\/EXAM\/[A-F0-9]{16}$/);
    const verified=(await write(api.post('/api/certificates/verify')).send({id:linkedExamId}).expect(200)).body.data;
    assert.equal(verified.candidateName,'Maya Kumar');
    assert.equal(verified.examName,paper.name);
    assert.equal(verified.type,'examination');
    assert.equal(verified.correctCount,undefined);
    const editExam=adminList+'/'+examCertificate._id+'/reissue';
    const change={candidateName:'Maya Mittal',examName:'Advanced testing',issueDate:'2025-03-12',completedAt:'2025-03-08',reason:'Correct exam record',updatedAt:details.updatedAt};
    await write(student.post(editExam)).send(change).expect(403);
    await write(admin.post(editExam)).send(change).expect(200);
    await write(admin.post(editExam)).send(change).expect(409);
    const corrected=(await write(api.post('/api/certificates/verify')).send({id:linkedExamId}).expect(200)).body.data;
    assert.equal(corrected.examName,change.examName);
    assert.equal(corrected.issueDate.slice(0,10),change.issueDate);
    assert.equal(corrected.completedAt.slice(0,10),change.completedAt);

    paymentStatus='refunded';
    const refund=JSON.stringify({event:'refund.processed',payload:{refund:{entity:{payment_id:'pay_examtest'}}}});
    await api.post('/api/payments/webhook').set('Content-Type','application/json').set('X-Razorpay-Signature',sign(secret,refund)).send(refund).expect(200);
    await student.get(examPath+'/certificate').set('X-DInterns','web').expect(404);
    await write(api.post('/api/certificates/verify')).send({id:certificateId}).expect(200).expect({data:{status:'revoked'}});
    await admin.get(preview).set('X-DInterns','web').expect(404);
    assert.equal((await models.referralRewards.findOne({paymentId:order._id}))?.active,false);
  }finally{globalThis.fetch=originalFetch;}
});

test('transactional email uses branded senders, escaped content and the requested logo',async()=>{
  for(let index=0;index<40&&await deliverNextEmail();index++){}
  for(const sender of ['verifyotp','info','internships','certificates','support','payments']){
    assert.ok(delivered.some(mail=>mail.from.includes(sender+'@dinterns.online')),sender+' email missing');
  }
  const reply=delivered.find(mail=>mail.from.includes('info@')&&mail.subject.startsWith('Reply to DInterns ticket'))!;
  assert.equal(reply.provider,'resend');
  assert.ok(reply.html.includes('<strong>Contact us</strong>')&&reply.html.includes('<em>more information</em>'));
  assert.ok(reply.html.includes('href="https://example.com/help"'));
  assert.ok(reply.text.includes('Help (https://example.com/help)'));
  for(const sender of ['verifyotp','support','internships','certificates','payments']){
    assert.ok(delivered.filter(mail=>mail.from.includes(sender+'@')).every(mail=>
      mail.provider===(['verifyotp','support'].includes(sender)?'resend':'brevo')));
  }
  assert.match(reply.html,/&lt;script&gt;ignored&lt;\/script&gt;/);
  assert.match(reply.html,/res\.cloudinary\.com\/rrglr4rn\/image\/upload\/v1795752873\/logo\.png/);
  assert.ok(delivered.some(mail=>mail.subject==='Your DInterns offer letter is ready'));
  assert.ok(delivered.some(mail=>mail.subject==='Your DInterns test examination certificate is ready'));
  assert.ok(delivered.some(mail=>mail.subject.includes('test payment confirmation')&&mail.text.includes('No money was charged')));
  assert.equal(await models.emailOutbox.countDocuments({status:'pending'}),0);
});


test('public contact requests reach the support inbox and accept staff email replies',async()=>{
  const contact={fullName:'Nisha Gupta',email:'visitor@example.com',phone:'+91 9812345670',category:'Other',subject:'Course enquiry',description:'I would like help choosing a programme.'};
  await write(api.post('/api/contact')).send({...contact,email:'invalid'}).expect(400);
  const {body:{data}}=await write(api.post('/api/contact')).send(contact).expect(201);
  assert.deepEqual(Object.keys(data),['ticketId']);
  const row=await models.tickets.findOne({ticketId:data.ticketId}).lean();
  assert.equal(row?.phone,contact.phone);
  const path='/api/admin/support/tickets/'+row?._id;
  await student.get('/api/support/tickets/'+row?._id).expect(404);
  const detail=(await admin.get(path).expect(200)).body.data;
  const chat=(await admin.get('/api/conversations/'+detail.conversationId+'/messages').expect(200)).body.data;
  assert.equal(chat.items[0].content,contact.description);
  await write(admin.post(path+'/reply')).send({content:'Our team can help with your enquiry.'}).expect(201);
  assert.equal(await deliverNextEmail(),true);
  const reply=delivered.findLast(mail=>mail.to.includes(contact.email));
  assert.match(reply?.from??'',/support@dinterns\.online/);
  assert.match(reply?.text??'',/Our team can help with your enquiry/);
  assert.ok(reply?.text.includes(data.ticketId));
});

test('closed tickets and related data expire after 60 days with retryable screenshot removal',async t=>{
  const {cleanSupportScreenshots,screenshotExpiry}=await import('../src/support-screenshots.js');
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZesAAAAASUVORK5CYII=','base64');
  const assets=new Set<string>();
  let failDeletion=false;
  t.mock.method(cloud.uploader,'upload_stream',(options:UploadApiOptions,callback:(err:null,result:Partial<UploadApiResponse>)=>void)=>{
    const id=options.public_id!;
    assert.match(id,/^dinterns\/support-screenshots\//);
    assert.equal(options.resource_type,'image');
    assert.equal(options.type,'authenticated');
    return new Writable({write(_chunk,_encoding,done){done();},final(done){
      assets.add(id);
      callback(null,{public_id:id,type:'authenticated',resource_type:'image',format:'png'});
      done();
    }});
  });
  t.mock.method(cloud.uploader,'destroy',async(id:string)=>{
    if(failDeletion)throw new Error('Storage unavailable');
    return {result:assets.delete(id)?'ok':'not found'};
  });
  const realFetch=globalThis.fetch;
  globalThis.fetch=async(input,options)=>{
    const url=new URL(String(input));
    if(url.hostname!=='api.cloudinary.com')return realFetch(input,options);
    assert.match(url.pathname,/\/image\/download$/);
    assert.equal(url.searchParams.get('type'),'authenticated');
    assert.ok(url.searchParams.get('signature'));
    assert.ok(assets.has(url.searchParams.get('public_id')??''));
    return new Response(new Uint8Array(png));
  };
  const contact=()=>write(api.post('/api/contact')).field('fullName','Nisha Gupta').field('email','images@example.com')
    .field('category','Other').field('subject','Screenshot help').field('description','Please check these screenshots.');
  try{
    await contact().attach('screenshots',Buffer.from('fake image'),{filename:'spoof.png',contentType:'image/png'}).expect(415);
    await contact().attach('screenshots',Buffer.alloc(5*1024*1024+1),'large.png').expect(413);
    const tooMany=contact();
    for(let i=0;i<4;i++)tooMany.attach('screenshots',png,'screen.png');
    await tooMany.expect(400);
    assert.equal(assets.size,0);
    const uploaded=await contact().attach('screenshots',png,'screen.png').attach('screenshots',png,'another.png').expect(201);
    const ticket=await models.tickets.findOne({ticketId:uploaded.body.data.ticketId}).orFail();
    const path='/api/admin/support/tickets/'+ticket._id;
    const detail=(await admin.get(path).expect(200)).body.data;
    assert.equal(detail.screenshots.length,2);
    const [first,second]=detail.screenshots.map((image:{_id:string})=>image._id);
    const imagePath=path+'/screenshots/'+first;
    await api.get(imagePath).expect(401);
    await student.get(imagePath).expect(403);
    await admin.get(imagePath).expect(200).expect('Content-Type',/image\/png/).expect('Cache-Control',/no-store/);

    failDeletion=true;
    await write(admin.delete(imagePath)).expect(502);
    assert.ok(await models.supportScreenshots.exists({_id:first}));
    failDeletion=false;
    await write(admin.delete(imagePath)).expect(204);
    await admin.get(imagePath).expect(404);
    assert.equal(assets.size,1);

    const status=(value:string)=>write(admin.patch(path+'/status')).send({status:value,priority:'Normal'}).expect(200);
    const {cleanClosedTickets}=await import('../src/retention.js');
    const lifetime=60*86400000;
    await write(admin.post(path+'/reply')).send({content:'Please check your settings.'}).expect(201);
    await status('Closed');
    const initial=(await models.tickets.findById(ticket._id).orFail()).closedAt;
    await status('Open');
    await cleanClosedTickets(new Date(initial.getTime()+lifetime));
    assert.equal((await models.tickets.findById(ticket._id).orFail()).closedAt,undefined);
    assert.equal((await models.supportScreenshots.findById(second))?.deleteAfter,undefined);
    await status('Closed');
    const closedAt=(await models.tickets.findById(ticket._id).orFail()).closedAt;
    assert.ok(closedAt>initial);
    await status('Closed');
    const expiry=new Date(closedAt.getTime()+lifetime);
    const href='/student/support?record='+ticket._id;
    const notice=await models.notifications.create({href,title:'Support ticket updated'});
    const subject='Reply to DInterns ticket '+ticket.ticketId;
    assert.ok(await models.emailOutbox.exists({subject}));
    await cleanClosedTickets(new Date(expiry.getTime()-1));
    assert.ok(await models.tickets.exists({_id:ticket._id}));
    assert.ok(await models.supportScreenshots.exists({_id:second}));
    await cleanClosedTickets(expiry);
    await admin.get(path).expect(404);
    assert.equal(await models.conversations.exists({ticketId:ticket._id}),null);
    assert.equal(await models.messages.exists({conversationId:detail.conversationId}),null);
    assert.equal(await models.notifications.exists({_id:notice._id}),null);
    assert.equal(await models.emailOutbox.exists({subject}),null);
    assert.equal(await models.audits.exists({targetId:String(ticket._id)}),null);
    failDeletion=true;
    await assert.rejects(cleanSupportScreenshots(expiry));
    assert.ok(await models.supportScreenshots.exists({_id:second}));
    failDeletion=false;
    await cleanSupportScreenshots(expiry);
    assert.equal(await models.supportScreenshots.exists({_id:second}),null);
    assert.equal(assets.size,0);
    assert.equal(screenshotExpiry(new Date('2026-12-31T13:00:00Z')).toISOString(),'2027-02-28T13:00:00.000Z');

    await write(student.post('/api/support/tickets')).field('category','Other').field('subject','Student screenshot')
      .field('description','An attached image from my account.').attach('screenshots',png,'screen.png').expect(201);
  }finally{globalThis.fetch=realFetch;}
});

test('admin inbox imports only support mail and sends a reply in the original email thread',async()=>{
  const base='/api/admin/support-mails',address='contact@dinterns.online';
  const first='d91c38d5-092b-49b7-9725-7fde887c00d2',next='6bd276d4-8b4c-4d5b-906e-45fb26428c9b';
  const old='f7c73b77-5a4d-4a2d-9d1e-d7bea92646db',attachment='692990a8-7aee-4ec6-a310-c92d6d3dbfce';
  const providerReply='f206b735-f257-4a68-abee-028dbfb6658a';
  const originMessage='<first@example.com>',sentMessage='<reply@dinterns.online>';
  const body=(id:string)=>({from:'Test Visitor <visitor@example.com>',to:[address],subject:id===old?'Re: Reply to DInterns ticket DI-T-123456ABCDEF':'Questions about applying',
    created_at:'2026-11-27T08:00:00Z',message_id:id===first?originMessage:'<'+id+'@example.com>',
    reply_to:['visitor@example.com'],text:id===first?null:'Thanks for your help.',
    html:id===first?'<p>Hello <b>DInterns</b></p><script>alert(1)</script>':null,
    headers:id===next?{'In-Reply-To':sentMessage}:{},
    attachments:id===first?[{id:attachment,filename:'information.pdf',size:1200}]:[],
  });
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async(input,options)=>{
    const url=new URL(String(input));
    if(url.hostname==='api.resend.com'&&url.pathname==='/emails/receiving')return Response.json({data:[{id:old,to:['support@dinterns.online']}],has_more:false});
    if(url.hostname==='api.resend.com'&&url.pathname.startsWith('/emails/receiving/')){
      if(url.pathname.endsWith('/'+attachment))return Response.json({download_url:'https://cdn.resend.app/test.pdf'});
      return Response.json(body(url.pathname.split('/').at(-1)!));
    }
    return originalFetch(input,options);
  };
  try{
    function event(type:string,data:Record<string,unknown>,valid=true){
      const raw=JSON.stringify({type,data}),id='msg_test_'+String(data.email_id??''),timestamp=String(Math.floor(Date.now()/1000));
      const key=Buffer.from(process.env.RESEND_WEBHOOK_SECRET!.slice(6),'base64');
      const signature=createHmac('sha256',key).update(id+'.'+timestamp+'.'+raw).digest('base64');
      return api.post('/api/webhooks/resend').set('Content-Type','application/json').set('svix-id',id)
        .set('svix-timestamp',timestamp).set('svix-signature','v1,'+(valid?signature:'invalid')).send(raw);
    }
    await api.get(base).expect(401);
    await student.get(base).expect(403);
    await event('email.received',{email_id:first,to:[address]},false).expect(400);
    await event('email.received',{email_id:first,to:['payments@dinterns.online']}).expect(200);
    assert.equal(await models.supportMailThreads.countDocuments(),0);
    await event('email.received',{email_id:first,to:[address]}).expect(200);
    await event('email.received',{email_id:first,to:[address]}).expect(200);
    const inbox=(await admin.get(base+'?unread=1&q=Questions').expect(200)).body.data;
    assert.equal(inbox.total,1);
    const thread=inbox.items[0],path=base+'/'+thread._id;
    const detail=(await admin.get(path).expect(200)).body.data;
    assert.equal(detail.items[0].body,'Hello DInterns');
    assert.equal(detail.items.length,1);
    const download=(await admin.get(base+'/messages/'+detail.items[0]._id+'/attachments/'+attachment).expect(200)).body.data;
    assert.equal(download.url,'https://cdn.resend.app/test.pdf');
    await write(admin.patch(path+'/read')).send({messageId:thread.lastIncomingId}).expect(200);
    await admin.get(base+'?unread=1').expect(200).expect(({body})=>assert.equal(body.data.total,0));
    const reply=(await write(admin.post(path+'/reply')).send({body:'Yes, we can help with your application.'}).expect(201)).body.data;
    assert.equal(await deliverNextEmail(),true);
    const sent=delivered.findLast(mail=>mail.to.includes('visitor@example.com'))!;
    assert.match(sent.from,/contact@dinterns\.online/);
    assert.equal(sent.subject,'Re: Questions about applying');
    assert.equal(sent.headers?.['In-Reply-To'],originMessage);
    assert.ok(sent.tags?.some(tag=>tag.name==='support_message'&&tag.value===reply.id));
    await event('email.sent',{email_id:providerReply,message_id:sentMessage,tags:{support_message:reply.id}}).expect(200);
    await event('email.received',{email_id:next,to:[address]}).expect(200);
    const updated=(await admin.get(path).expect(200)).body.data;
    assert.equal(updated.items.length,3);
    assert.equal(updated.thread.unread,true);
    assert.equal(updated.items.find((message:{_id:string})=>message._id===reply.id).deliveryStatus,'sent');
    const matched=await models.tickets.create({ticketId:'DI-T-123456ABCDEF',email:'visitor@example.com',status:'Awaiting Student Reply',
      autoCloseStartedAt:new Date('2026-11-26'),autoCloseAt:new Date('2026-11-28')});
    await write(admin.post(base+'/import')).send({}).expect(200).expect(({body})=>assert.equal(body.data.imported,1));
    assert.ok(await models.tickets.exists({_id:matched._id,status:'In Progress',autoCloseAt:null}));
    await write(admin.post(base+'/import')).send({}).expect(200).expect(({body})=>assert.equal(body.data.imported,0));
    await admin.get(base+'?mailbox=support%40dinterns.online').expect(200).expect(({body})=>assert.equal(body.data.total,1));
    const {cleanSupportMail}=await import('../src/mail-retention.js');
    const changeDays=(supportMailDays:number)=>write(admin.patch('/api/admin/settings')).send({signatory:'Programme Coordinator',supportMailDays});
    const cutoff=new Date('2027-01-01');
    const fixture=async(days:number)=>models.supportMailThreads.create({lastAt:new Date(+cutoff-days*86400000)});
    const expired=await fixture(30),protectedMail=await fixture(31),recent=await fixture(29);
    await models.supportMailMessages.create({threadId:expired._id,body:'expired'});
    await write(admin.patch(base+'/'+protectedMail._id+'/star')).send({starred:true}).expect(200);
    await admin.get(base+'?starred=1').expect(200).expect(({body})=>assert.equal(body.data.total,1));
    await write(admin.patch(path+'/star')).send({starred:true}).expect(200);
    assert.equal((await admin.get(base)).body.data.retentionDays,30);
    await cleanSupportMail(cutoff);
    assert.ok(!await models.supportMailMessages.exists({threadId:expired._id}));
    assert.ok(!await models.supportMailThreads.exists({_id:expired._id}));
    assert.ok(await models.supportMailThreads.exists({_id:recent._id}));
    await changeDays(14).expect(200);
    await cleanSupportMail(cutoff);
    assert.ok(!await models.supportMailThreads.exists({_id:recent._id}));
    assert.ok(await models.supportMailThreads.exists({_id:protectedMail._id}));
    await changeDays(30).expect(200);
    const targets=[updated.thread,protectedMail].map(t=>({id:String(t._id),lastAt:new Date(t.lastAt).toISOString()}));
    const remove=()=>write(admin.delete(base)).send({threads:targets});
    await remove().expect(409);
    for(const t of targets)await write(admin.patch(base+'/'+t.id+'/star')).send({starred:false}).expect(200);
    await remove().expect(200).expect(({body})=>assert.equal(body.data.deleted,2));
    await admin.get(path).expect(404);
    assert.equal(await models.supportMailMessages.countDocuments({threadId:thread._id}),0);
    await event('email.received',{email_id:first,to:[address]}).expect(200);
    await write(admin.post(base+'/import')).send({}).expect(200).expect(({body})=>assert.equal(body.data.imported,0));
    assert.equal(await models.supportMailThreads.countDocuments(),0);
  }finally{globalThis.fetch=originalFetch;}
});

test('retention removes expired storage while preserving exam results and support mail status',async()=>{
  const {runRetentionSweep}=await import('../src/retention.js');
  const now=new Date(),daysAgo=(days:number)=>new Date(now.getTime()-days*86400000);
  const user=await models.users.findOne({email:account(2).email});
  const exam=await models.examinations.findOne({name:'Web Fundamentals'});
  assert.ok(user&&exam);
  const fixture={userId:user._id,examId:exam._id,examName:'Retention fixture',passingPercentage:50,totalQuestions:1,
    questions:[{question:'What marks up a web page?',options:['HTML','CSS'],correctIndex:0}],answers:{0:0}};
  const completed=await models.examAttempts.create({...fixture,active:false,submittedAt:daysAgo(90),correctCount:1,passed:true});
  const recent=await models.examAttempts.create({...fixture,active:false,submittedAt:daysAgo(89),correctCount:1,passed:true});
  const active=await models.examAttempts.create({...fixture,examId:new mongoose.Types.ObjectId(),active:true,deadline:new Date(now.getTime()+60_000)});
  const expired=await models.examAttempts.create({...fixture,examId:new mongoose.Types.ObjectId(),active:true,deadline:daysAgo(91)});
  const receipt=await models.examCertificates.create({examId:exam._id,attemptId:completed._id,userId:user._id,certificateId:'DI/EXAM/9999999999999999',status:'issued'});
  const outbox=await models.emailOutbox.create([
    {status:'sent',mail:{lines:['keep the sent message in support inbox']}},
    {status:'failed',mail:{lines:['keep the delivery result']}},
    {status:'pending',mail:{lines:['still queued']}},
    {status:'sent',mail:{lines:['recently sent']}},
  ]);
  for(const job of outbox.slice(0,3))await models.emailOutbox.collection.updateOne({_id:job._id},{$set:{updatedAt:daysAgo(30)}});
  const thread=await models.supportMailThreads.create({subject:'Retention test',mailbox:'support@dinterns.online'});
  const messages=await models.supportMailMessages.create(outbox.slice(0,2).map(job=>({threadId:thread._id,direction:'outgoing',outboxId:job._id,body:'Keep this reply'})));
  const codes=mongoose.connection.db!.collection('recovery_codes');
  const staleCode=(await codes.insertOne({createdAt:daysAgo(31)})).insertedId;
  const recentCode=(await codes.insertOne({createdAt:daysAgo(29)})).insertedId;
  const notices=await models.notifications.create([
    {userId:user._id,title:'Expired read notification',createdAt:daysAgo(16),readAt:daysAgo(15)},
    {userId:user._id,title:'Recently read old notification',createdAt:daysAgo(31),readAt:daysAgo(14)},
    {userId:user._id,title:'Expired unread notification',createdAt:daysAgo(30)},
    {userId:user._id,title:'Recent unread notification',createdAt:daysAgo(29)},
  ]);
  await write(student.patch('/api/notifications/'+notices[0]._id+'/read')).expect(200);
  assert.equal((await models.notifications.findById(notices[0]._id))?.readAt.getTime(),daysAgo(15).getTime());
  const indexes=await models.notifications.collection.indexes();
  assert.equal(indexes.find(index=>index.key.readAt===1&&Object.keys(index.key).length===1)?.expireAfterSeconds,30*86400);

  await runRetentionSweep(now);
  await runRetentionSweep(now);

  for(const attempt of [completed,expired]){
    const data=await models.examAttempts.collection.findOne({_id:attempt._id});
    assert.equal(data?.questions,undefined);
    assert.equal(data?.answers,undefined);
    assert.equal(data?.passed,true);
    assert.equal(data?.correctCount,1);
  }
  for(const attempt of [recent,active]){
    assert.ok((await models.examAttempts.collection.findOne({_id:attempt._id}))?.questions.length);
  }
  assert.ok(await models.examCertificates.exists({_id:receipt._id,attemptId:completed._id}));
  const attemptPath='/api/student/examinations/attempts/'+completed._id;
  await student.get(attemptPath).expect(200).expect(({body})=>assert.equal(body.data.passed,true));
  await write(student.patch(attemptPath+'/answer')).send({index:0,option:0}).expect(200).expect(({body})=>assert.equal(body.data.correctCount,1));
  for(const [index,original] of messages.entries()){
    assert.equal(await models.emailOutbox.exists({_id:outbox[index]._id}),null);
    const message=await models.supportMailMessages.findById(original._id);
    assert.equal(message?.deliveryStatus,outbox[index].status);
    assert.equal(message?.body,'Keep this reply');
  }
  const mail=await admin.get('/api/admin/support-mails/'+thread._id).expect(200);
  assert.deepEqual(mail.body.data.items.map((row:{deliveryStatus:string})=>row.deliveryStatus).sort(),['failed','sent']);
  assert.ok(await models.emailOutbox.exists({_id:outbox[2]._id}));
  assert.ok(await models.emailOutbox.exists({_id:outbox[3]._id}));
  assert.equal(await codes.findOne({_id:staleCode}),null);
  assert.ok(await codes.findOne({_id:recentCode}));
  for(const index of [0,2])assert.equal(await models.notifications.exists({_id:notices[index]._id}),null);
  for(const index of [1,3])assert.ok(await models.notifications.exists({_id:notices[index]._id}));
});

test('admin storage measures collections and enforces safe cleanup policies',async()=>{
  const base='/api/admin/operations/storage';
  await api.get(base+'/main').expect(401);
  await student.get(base+'/rules').expect(403);
  const report=(await admin.get(base+'/main').expect(200)).body.data;
  assert.equal(report.status,'online');
  const users=report.rows.find((r:{name:string})=>r.name==='users');
  assert.ok(users.count>0&&users.data>0&&users.indexes>0);
  assert.equal(users.email,undefined);
  const patch=(key:string,previous:number,days:number)=>write(admin.patch(base+'/rules')).send({key,previous,days});
  await patch('tickets',60,7).expect(400);
  await patch('read',15,31).expect(400);
  await patch('read',15,2).expect(200);
  await patch('read',15,3).expect(409);
  await patch('tasks',0,3).expect(200);
  const old=new Date(Date.now()-4*86400000);
  const done=await models.employeeTasks.create({status:'Completed',completedAt:old});
  const open=await models.employeeTasks.create({status:'Assigned',completedAt:old});
  const read=await models.notifications.create({readAt:old});
  const {runRetentionSweep}=await import('../src/retention.js');
  await runRetentionSweep();
  assert.ok(!await models.employeeTasks.exists({_id:done._id}));
  assert.ok(await models.employeeTasks.exists({_id:open._id}));
  assert.ok(!await models.notifications.exists({_id:read._id}));
  await patch('tasks',3,0).expect(200);
  await patch('read',2,15).expect(200);
  await models.employeeTasks.deleteOne({_id:open._id});
});

test('admin dashboard and Payments list combine verified transactions and related certificates',async()=>{
  const fetchOverview=async(mode:'live'|'test')=>(await admin.get('/api/admin/dashboard?paymentMode='+mode).expect(200)).body.data;
  const beforeLive=await fetchOverview('live'),beforeTest=await fetchOverview('test');
  const liveEnrollment=new mongoose.Types.ObjectId(),testEnrollment=new mongoose.Types.ObjectId();
  // The capture and issuance dates fall in April in India, even though UTC is still in March.
  const recordedAt=new Date('2024-03-31T21:00:00.000Z'),printedDate=new Date('2024-02-01T00:00:00.000Z');
  const paid={status:'paid',verifiedAt:recordedAt,currency:'INR'};
  const internship=await models.payments.create({...paid,enrollmentId:liveEnrollment,testMode:false,amountInPaise:9900,refundAmount:500,domainName:'Frontend Development'});
  const testInternship=await models.payments.create({...paid,enrollmentId:testEnrollment,testMode:true,amountInPaise:9900});
  const exam=await models.examPayments.create({...paid,examId:new mongoose.Types.ObjectId(),examName:'JavaScript',testMode:false,amountInPaise:2900,refundAmount:400});
  const sandboxExam=await models.examPayments.create({...paid,testMode:true,amountInPaise:2900});
  await models.examPayments.create({...paid,testMode:false,amountInPaise:2900,status:'refunded'});
  const certificateRecordId=new mongoose.Types.ObjectId();
  const dateEdit=await models.certificateDatePayments.create({...paid,enrollmentId:liveEnrollment,certificateRecordId,testMode:false,
    amountInPaise:1900,status:'needs_review',startDate:new Date('2024-03-01'),endDate:new Date('2024-04-01')});
  await models.certificateDatePayments.create({...paid,testMode:false,amountInPaise:1900,status:'pending'});
  await models.certificates.create([
    {_id:certificateRecordId,enrollmentId:liveEnrollment,certificateId:'report-internship-live',status:'issued',paymentId:internship._id,
      domainName:'Frontend Development',createdAt:recordedAt,issueDate:printedDate},
    {enrollmentId:testEnrollment,certificateId:'report-internship-test',status:'issued',paymentId:testInternship._id,createdAt:recordedAt,issueDate:printedDate},
  ]);
  await models.examCertificates.create([
    {certificateId:'report-skill-live',status:'issued',testMode:false,paymentId:exam._id,createdAt:recordedAt,issueDate:recordedAt},
    {certificateId:'report-skill-test',status:'issued',testMode:true,paymentId:sandboxExam._id,createdAt:recordedAt,issueDate:recordedAt},
  ]);
  const value=(data:{stats:{label:string;value:number}[]},label:string)=>data.stats.find(row=>row.label===label)!.value;
  for(const [mode,baseline,expectedPayments,expectedAmount] of [
    ['live',beforeLive,3,138],['test',beforeTest,2,128],
  ] as const){
    const result=await fetchOverview(mode);
    assert.equal(result.paymentMode,mode);
    assert.equal(value(result,'Successful payments')-value(baseline,'Successful payments'),expectedPayments);
    assert.equal(value(result,'Payment revenue')-value(baseline,'Payment revenue'),expectedAmount);
    assert.equal(value(result,'Certificates issued')-value(baseline,'Certificates issued'),2);
    assert.equal(value(result,'Certificates unlocked')-value(baseline,'Certificates unlocked'),2);
    assert.ok(result.charts['Certificates issued'].some((row:{_id:string;value:number})=>row._id==='2024-04'&&row.value===2));
    assert.ok(result.charts['Monthly revenue (₹)'].some((row:{_id:string;value:number})=>row._id==='2024-04'&&row.value===expectedAmount));
  }
  const path='/api/admin/payments',day='from=2024-04-01&to=2024-04-01';
  await student.get(path).expect(403);
  const list=await admin.get(path+'?'+day).expect('Cache-Control',/no-store/).expect(200);
  assert.equal(list.body.data.total,5);
  assert.deepEqual(new Set(list.body.data.items.map((row:{kind:string})=>row.kind)),new Set(['internship','skill','date-edit']));
  const filtered=await admin.get(path+'?'+day+'&kind=skill&paymentMode=live&q=report-skill-live').expect(200);
  assert.equal(filtered.body.data.total,1);
  assert.equal(filtered.body.data.items[0]._id,String(exam._id));
  assert.equal(filtered.body.data.items[0].programName,'JavaScript');
  const correction=(await admin.get(path+'/'+dateEdit._id).expect(200)).body.data;
  assert.equal(correction.certificateId,'report-internship-live');
  assert.equal(correction.status,'needs_review');
  assert.equal(correction.kind,'date-edit');
  assert.equal(correction.startDate,'2024-03-01T00:00:00.000Z');
  await write(admin.post(path+'/'+exam._id+'/reconcile')).send({}).expect(200);
  await write(admin.post(path+'/'+dateEdit._id+'/reconcile')).send({}).expect(200);
  const issued=(await admin.get('/api/admin/certificates?q=report-&status=issued').expect(200)).body.data;
  assert.equal(issued.total,4);
  assert.deepEqual(new Set(issued.items.map((row:{kind:string})=>row.kind)),new Set(['internship','skill']));
});

test('catalogues rank distinct applicants and completed exam takers before pagination',async()=>{
  const people=Array.from({length:4},()=>new mongoose.Types.ObjectId());
  const [popularDomain,otherDomain,hiddenDomain]=await models.domains.create([
    {domainName:'Z Ranked Domain',domainCode:'RANKZ',status:'active',taskPdfPublicId:'internal-task'},
    {domainName:'A Ranked Domain',domainCode:'RANKA',status:'active'},
    {domainName:'Hidden Ranked Domain',domainCode:'RANKH',status:'archived'},
  ]);
  const [popularExam,otherExam,privateExam,...extraExams]=await models.examinations.create([
    {name:'Z Ranked Exam',status:'published',questions:[]},
    {name:'A Ranked Exam',status:'published'},
    {name:'Private Ranked Exam',status:'draft'},
    ...Array.from({length:12},(_,index)=>({name:'Extra Ranked Exam '+index,status:'published'})),
  ]);
  const domainIds=[popularDomain._id,otherDomain._id,hiddenDomain._id];
  const examIds=[popularExam._id,otherExam._id,privateExam._id,...extraExams.map(exam=>exam._id)];
  try{
    const applications=[[popularDomain,0],[popularDomain,0],[popularDomain,1],[otherDomain,0],[hiddenDomain,0]] as const;
    await models.enrollments.create(applications.map(([domain,index],number)=>({
      domainId:domain._id,userId:people[index],studentInternshipId:'DI/RANK/'+number,active:false,
    })));
    await models.examAttempts.create([
      ...[0,0,1,2].map(index=>({examId:popularExam._id,userId:people[index],active:false,submittedAt:new Date()})),
      {examId:otherExam._id,userId:people[0],active:false,submittedAt:new Date()},
      {examId:otherExam._id,userId:people[3],active:true},
      {examId:privateExam._id,userId:people[0],active:false,submittedAt:new Date()},
    ]);
    const publicDomains=(await api.get('/api/internships').expect(200)).body.data;
    const rank=publicDomains.filter((row:{domainCode:string})=>row.domainCode.startsWith('RANK'));
    assert.deepEqual(rank.map((row:{domainCode:string;applicantCount:number})=>[row.domainCode,row.applicantCount]),[['RANKZ',2],['RANKA',1]]);
    assert.equal(rank[0].taskPdfPublicId,undefined);
    const staffDomains=(await admin.get('/api/admin/domains?q=Ranked%20Domain').expect(200)).body.data.items;
    assert.equal(staffDomains[0].applicantCount,2);
    assert.equal(staffDomains[0].taskPdfPublicId,undefined);
    const publicExams=(await api.get('/api/examinations?page=1').expect(200)).body.data;
    assert.equal(publicExams.items[0]._id,String(popularExam._id));
    assert.equal(publicExams.items[0].examTakerCount,3);
    assert.equal(publicExams.items[0].questions,undefined);
    assert.ok(!publicExams.items.some((row:{_id:string})=>row._id===String(privateExam._id)));
    assert.equal(publicExams.items.find((row:{_id:string})=>row._id===String(otherExam._id)).examTakerCount,1);
    const staffExams=(await admin.get('/api/admin/examinations').expect(200)).body.data;
    assert.equal(staffExams.items[0].examTakerCount,3);
  }finally{
    await models.enrollments.deleteMany({domainId:{$in:domainIds}});
    await models.examAttempts.deleteMany({examId:{$in:examIds}});
    await models.examinations.deleteMany({_id:{$in:examIds}});
    await models.domains.deleteMany({_id:{$in:domainIds}});
  }
});

async function featureStudent(name:string,number:string){
  const row=await models.users.create({
    fullName:'Feature Student',email:name+'@example.com',mobileNumber:'+91'+number,
    passwordHash:await bcrypt.hash(initialPassword,4),emailVerified:true,
  });
  const agent=supertest.agent(createApp());
  await write(agent.post('/api/auth/login')).send({identifier:row.email,password:initialPassword}).expect(200);
  return {row,agent};
}

test('admin overview returns the latest ten permitted records and applications report workflow progress',async()=>{
  const active=workflow.stages.active;
  const domainId=new mongoose.Types.ObjectId(),now=Date.now(),openedAt=new Date(now-60_000);
  const repeatedStudentId=new mongoose.Types.ObjectId();
  const base={domainId,applicationStatus:'approved',internshipStatus:active,applicationDate:openedAt,
    offerLetterAccessedAt:openedAt,taskDocumentAccessedAt:openedAt,deadlineAt:new Date(now+600_000)};
  const rows=await models.enrollments.create([
    ...Array.from({length:12},(_,index)=>({...base,userId:index<2?repeatedStudentId:new mongoose.Types.ObjectId(),studentInternshipId:'DI/PROGRESS/'+index,
      applicationDetails:{fullName:'Overview Fixture '+index},approvedAt:new Date(now+index*1000)})),
    {...base,studentInternshipId:'DI/PROGRESS/pay',applicationDetails:{fullName:'Overview Fixture Payment'},
      internshipStatus:workflow.stages.payment,submissionStatus:'approved'},
    {...base,studentInternshipId:'DI/PROGRESS/expired',applicationDetails:{fullName:'Overview Fixture Expired'},deadlineAt:openedAt},
    {...base,studentInternshipId:'DI/PROGRESS/review',applicationDetails:{fullName:'Overview Fixture Review'},
      internshipStatus:workflow.stages.reviewing,deadlineAt:openedAt,submissionStatus:'pending'},
  ]);
  try{
    const overview=(await admin.get('/api/admin/dashboard').expect(200)).body.data;
    assert.equal(overview.stats.length,16);
    for(const card of overview.stats){
      assert.equal(card.canView,true);
      const response=await admin.get('/api/admin/dashboard/'+card.id).expect(200);
      assert.ok(response.body.data.length<=10,card.id);
    }
    const activeRows=(await admin.get('/api/admin/dashboard/active-interns').expect(200)).body.data;
    assert.deepEqual(activeRows.map((row:{title:string})=>row.title),
      Array.from({length:10},(_,index)=>'Overview Fixture '+(11-index)));
    await student.get('/api/admin/dashboard/active-interns').expect(403);
    const path='/api/admin/applications?domain='+domainId+'&q=Overview%20Fixture';
    const result=(await admin.get(path).expect(200)).body.data;
    assert.equal(result.total,15);
    const counts=Object.fromEntries(result.progressOptions.map(({key,count}:{key:string;count:number})=>[key,count]));
    assert.equal(counts['tasks-due'],12);
    assert.equal(result.progressOptions.find((stage:{key:string})=>stage.key==='tasks-due').students,11);
    assert.equal(counts['payment-pending'],1);
    assert.equal(counts.expired,1);
    assert.equal(counts['submission-review'],1);
    const pending=(await admin.get(path+'&progress=payment-pending&status=approved').expect(200)).body.data;
    assert.equal(pending.total,1);
    assert.equal(pending.items[0].studentInternshipId,'DI/PROGRESS/pay');
    assert.equal((await admin.get('/api/admin/applications/'+rows[12]._id).expect(200)).body.data.progress,'payment-pending');
    await admin.get(path+'&progress=invalid').expect(400);
    const testPayments=(await admin.get('/api/admin/dashboard/successful-payments?paymentMode=test').expect(200)).body.data;
    const livePayments=(await admin.get('/api/admin/dashboard/successful-payments?paymentMode=live').expect(200)).body.data;
    assert.ok(testPayments.length&&livePayments.length);
    assert.ok(testPayments.every((row:{id:string})=>!livePayments.some((live:{id:string})=>live.id===row.id)));
  }finally{
    await models.enrollments.deleteMany({domainId});
  }
});

test('promo codes enforce audience, certificate type, expiry and usage cap, and waive 100% orders without a gateway',async()=>{
  const primary=await featureStudent('promo-primary','9812345741'),secondary=await featureStudent('promo-secondary','9812345742');
  const enrolled=async(userId:unknown,number:string)=>models.enrollments.create({
    userId,studentInternshipId:'DI/PROMO/'+number,domainName:'Python',
    applicationDetails:{fullName:'Feature Student'},submissionStatus:'approved',internshipStatus:workflow.stages.payment,
    ...workflow.internshipTerm(new Date()),
  });
  const internship=await enrolled(primary.row._id,'000001'),otherInternship=await enrolled(secondary.row._id,'000002');
  await models.enrollments.updateOne({_id:internship._id},{$unset:{submissionStatus:1},$set:{
    internshipStatus:workflow.stages.active,submissionVersion:0,totalTasks:4,minimumRequiredTasks:2,taskDocumentAccessedAt:new Date(),
  }});
  const project=(await write(primary.agent.post('/api/student/enrollments/'+internship._id+'/submissions')).send({
    certificateName:'Feature Student',confirmed:true,taskLinks:['https://example.com/task1','https://example.com/task2','https://example.com/task3'],linkedinPostLink:'https://example.com/offer',
  }).expect(201)).body.data;
  await write(admin.post('/api/admin/submissions/'+project._id+'/review')).send({
    decision:'approved',feedback:'All three tasks passed.',tasks:['Accepted','Accepted','Accepted'],performance:'Good',
  }).expect(200);
  await models.referrals.create({userId:primary.row._id,coordinatorId:new mongoose.Types.ObjectId(),revision:0});
  const expiryDate=new Date(Date.now()+86_400_000).toISOString().slice(0,10);
  const selected={code:'free099',product:'internship',percent:100,audience:'selected',selectedEmails:[primary.row.email],expiryDate,maxUsers:1};
  await write(primary.agent.post('/api/admin/promos')).send(selected).expect(403);
  await write(admin.post('/api/admin/promos')).send(selected).expect(201).expect(({body})=>assert.equal(body.data.code,'FREE099'));
  const quote='/api/payments/promo/quote';
  await write(secondary.agent.post(quote)).send({product:'internship',referenceId:String(otherInternship._id),code:'FREE099'}).expect(400);
  await write(primary.agent.post(quote)).send({product:'internship',referenceId:String(internship._id),code:'free099'}).expect(200)
    .expect(({body})=>assert.equal(body.data.amountInPaise,0));
  const free=await write(primary.agent.post('/api/payments/create-order')).send({enrollmentId:String(internship._id),promoCode:'FREE099'}).expect(200);
  assert.equal(free.body.data.status,'paid');
  assert.equal(free.body.data.amountInPaise,0);
  assert.equal((await models.enrollments.findById(internship._id))?.internshipStatus,workflow.stages.review);
  assert.ok(await models.certificates.exists({enrollmentId:internship._id,status:'issued'}));
  const submission=await models.submissions.findOne({enrollmentId:internship._id}).lean();
  assert.equal(submission?.paymentReceipt.promoCode,'FREE099');
  assert.equal(submission?.paymentReceipt.amountInPaise,0);
  assert.equal(submission?.paymentReceipt.discountInPaise,9900);
  const adminDetail=(await admin.get('/api/admin/submissions/'+submission?._id).expect(200)).body.data;
  assert.deepEqual(adminDetail.paymentReceipt,submission?.paymentReceipt);
  assert.equal(await models.referralRewards.countDocuments({paymentId:free.body.data._id}),0);
  assert.equal((await models.payments.findById(free.body.data._id))?.gatewayOrderId,'promo_'+free.body.data._id);

  const examId=new mongoose.Types.ObjectId(),freeExamId=new mongoose.Types.ObjectId();
  for(const [person,id] of [[primary,examId],[secondary,examId],[secondary,freeExamId]] as const){
    await models.examAttempts.create({examId:id,userId:person.row._id,examName:'Python',passed:true,active:false,submittedAt:new Date()});
  }
  await write(primary.agent.post(quote)).send({product:'skill',referenceId:String(examId),code:'FREE099'}).expect(400);
  const publicCode={code:'HALF029',product:'skill',percent:50,audience:'everyone',expiryDate,maxUsers:1};
  await write(admin.post('/api/admin/promos')).send(publicCode).expect(201);
  await write(admin.post('/api/admin/promos')).send({...publicCode,code:'FREE029',percent:100}).expect(201);
  const freeExam=await write(secondary.agent.post('/api/payments/exam/order')).send({examId:String(freeExamId),promoCode:'FREE029'}).expect(200);
  assert.equal(freeExam.body.data.status,'paid');
  assert.ok(await models.examCertificates.exists({paymentId:freeExam.body.data._id,status:'issued'}));
  await write(primary.agent.post(quote)).send({product:'skill',referenceId:String(examId),code:'HALF029'}).expect(200)
    .expect(({body})=>assert.equal(body.data.amountInPaise,1450));

  const originalFetch=globalThis.fetch;
  let calls=0;
  globalThis.fetch=async(input,options)=>{
    if(String(input)==='https://api.razorpay.com/v1/orders'){
      calls++;
      const data=JSON.parse(String(options?.body));
      assert.equal(data.amount,1450);
      return Response.json({id:'order_PromoCase',amount:data.amount,currency:'INR',status:'created',receipt:data.receipt});
    }
    return originalFetch(input,options);
  };
  try{
    const attempts=await Promise.all([primary,secondary].map(({agent})=>write(agent.post('/api/payments/exam/order'))
      .send({examId:String(examId),promoCode:'HALF029'})));
    assert.deepEqual(attempts.map(response=>response.status).sort(),[200,409]);
    assert.equal(attempts.find(response=>response.status===200)?.body.data.amountInPaise,1450);
    assert.equal(calls,1);
    assert.equal((await models.promos.findOne({code:'HALF029'}))?.used,1);
  }finally{globalThis.fetch=originalFetch;}
  await models.promos.updateOne({code:'HALF029'},{$set:{expiresAt:new Date(0)}});
  await write(primary.agent.post(quote)).send({product:'skill',referenceId:String(examId),code:'HALF029'}).expect(400);
  assert.equal((await models.promos.collection.indexes()).find(index=>index.key.expiresAt===1)?.expireAfterSeconds,0);
});

test('broadcasts require opted-in accounts, admin review and one provider send per request',async()=>{
  const target=await featureStudent('broadcast','9829991137');
  const path='/api/admin/broadcast',preferences='/api/email-preferences';
  const member={id:'member-1',email:target.row.email,unsubscribed:false};
  const id='790e65ba-4fde-4a98-a1d0-4193b170db41';
  let subscribed=false;
  let sends=0;
  let failSend=false;
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async(input,options)=>{
    const url=new URL(String(input));
    if(url.origin!=='https://api.resend.com')return originalFetch(input,options);
    assert.equal(new Headers(options?.headers).get('authorization'),'Bearer re_test_broadcast_fixture');
    if(url.pathname==='/segments/'+broadcastSegment+'/contacts'){
      assert.equal(url.searchParams.get('limit'),'100');
      return Response.json({data:subscribed?[member]:[],has_more:false});
    }
    if(url.pathname==='/contacts/'+encodeURIComponent(member.email)&&options?.method==='GET'){
      return subscribed?Response.json(member):Response.json({},{status:404});
    }
    if(url.pathname==='/contacts'&&options?.method==='POST'){
      assert.deepEqual(JSON.parse(String(options.body)),{email:member.email,segments:[{id:broadcastSegment}]});
      subscribed=true;
      return Response.json({id:member.id},{status:201});
    }
    if(url.pathname==='/contacts/member-1/segments'){
      return Response.json({data:subscribed?[{id:broadcastSegment}]:[],has_more:false});
    }
    if(url.pathname==='/contacts/'+encodeURIComponent(member.email)+'/segments/'+broadcastSegment&&options?.method==='DELETE'){
      subscribed=false;
      return Response.json({id:broadcastSegment});
    }
    assert.equal(url.pathname,'/broadcasts');
    assert.equal(options?.method,'POST');
    sends++;
    if(failSend)throw new Error('Simulated timeout');
    const payload=JSON.parse(String(options?.body));
    assert.equal(payload.segment_id,broadcastSegment);
    assert.equal(payload.from,'DInterns <info@dinterns.online>');
    assert.equal(payload.send,true);
    assert.match(payload.html,/<h1>New internships<\/h1>/);
    assert.match(payload.html,/href="\{\{\{RESEND_UNSUBSCRIBE_URL\}\}\}"/);
    return Response.json({id},{status:201});
  };
  try{
    await target.agent.get(path).expect(403);
    assert.equal((await target.agent.get(preferences).expect(200)).body.data.subscribed,false);
    assert.equal((await admin.get(path).expect(200)).body.data.count,0);
    const draft={subject:'DInterns updates',mode:'html',body:'<html><body><h1>New internships</h1></body></html>'};
    const request={...draft,expectedCount:1,requestId:'2c9f7679-6a92-4d53-94df-8735dfcf96fb'};
    await write(admin.post(path)).send(request).expect(409);
    await write(target.agent.patch(preferences)).send({subscribe:true}).expect(200);
    assert.equal((await target.agent.get(preferences).expect(200)).body.data.subscribed,true);
    assert.equal((await admin.get(path).expect(200)).body.data.count,1);
    const plain=await write(admin.post(path+'/preview')).send({subject:'DInterns updates',mode:'text',body:'Literal <b>text</b>'}).expect(200);
    assert.match(plain.body.data.html,/Literal &lt;b&gt;text&lt;\/b&gt;/);
    const preview=await write(admin.post(path+'/preview')).send(draft).expect(200);
    assert.match(preview.body.data.html,/Unsubscribe<\/a><\/p><\/body>/);
    const queued=await write(admin.post(path)).send(request).expect(201);
    assert.equal(queued.body.data.broadcastId,id);
    await write(admin.post(path)).send(request).expect(200);
    assert.equal(sends,1);
    failSend=true;
    const uncertain={...request,requestId:'ee56339f-8e50-499d-aa26-fc66c17c684a'};
    await write(admin.post(path)).send(uncertain).expect(502);
    await write(admin.post(path)).send(uncertain).expect(409);
    assert.equal(sends,2);
    await write(target.agent.patch(preferences)).send({subscribe:false}).expect(200);
    assert.equal((await admin.get(path).expect(200)).body.data.count,0);
  }finally{
    globalThis.fetch=originalFetch;
  }
});

test('admin direct mail looks up recipient activities, suggests editable text and sends without storing a copy',async()=>{
  const target=await featureStudent('direct-mail','9812345743'),unrelated=await featureStudent('direct-mail-other','9812345744');
  const [completed,ongoing,foreign,exam]=await Promise.all([
    models.enrollments.create({userId:target.row._id,studentInternshipId:'DI/MAIL/000001',domainName:'Python',internshipStatus:workflow.stages.complete}),
    models.enrollments.create({userId:target.row._id,studentInternshipId:'DI/MAIL/000002',domainName:'Web Development',internshipStatus:workflow.stages.active}),
    models.enrollments.create({userId:unrelated.row._id,studentInternshipId:'DI/MAIL/000003',domainName:'Data Science',internshipStatus:workflow.stages.active}),
    models.examAttempts.create({userId:target.row._id,examId:new mongoose.Types.ObjectId(),examName:'JavaScript',submittedAt:new Date(),passed:true}),
  ]);
  const path='/api/admin/send-mail',address=target.row.email;
  const python=await models.domains.create({domainName:'Mail Python',domainCode:'MAILPY'});
  const web=await models.domains.create({domainName:'Mail Web',domainCode:'MAILWEB'});
  await models.enrollments.updateOne({_id:completed._id},{$set:{domainId:python._id}});
  await models.enrollments.updateOne({_id:ongoing._id},{$set:{domainId:web._id}});
  await models.users.collection.updateOne({_id:target.row._id},{$set:{createdAt:new Date('2026-01-01T19:00:00Z')}});

  await target.agent.get(path+'/recipients').expect(403);
  const all=(await admin.get(path+'/recipients').query({all:1,q:address}).expect(200)).body.data;
  assert.deepEqual(all,[address]);
  const list=(await admin.get(path+'/recipients').query({q:address.toUpperCase(),from:'2026-01-02',to:'2026-01-02',
    domain:String(python._id),progress:'completed'}).expect(200)).body.data;
  assert.equal(list.total,1);
  assert.deepEqual(list.items,[{email:address,fullName:target.row.fullName}]);
  await admin.get(path+'/recipients').query({q:address,from:'2026-01-01',to:'2026-01-01'}).expect(200)
    .expect(({body})=>assert.equal(body.data.total,0));
  await admin.get(path+'/recipients').query({domain:String(web._id),progress:'completed'}).expect(200)
    .expect(({body})=>assert.equal(body.data.total,0));
  await admin.get(path+'/options').expect(200).expect(({body})=>{
    assert.ok(body.data.domains.some((domain:{_id:string})=>domain._id===String(python._id)));
    assert.ok(body.data.progress.some((stage:{value:string})=>stage.value==='completed'));
  });
  await target.agent.get(path+'/templates').expect(403);
  const note={name:'Lab follow-up',subject:'Weekly reminder',message:'Please review your progress.'};
  const template=(await write(admin.post(path+'/templates')).send(note).expect(201)).body.data;
  await write(admin.post(path+'/templates')).send({...note,name:note.name.toUpperCase()}).expect(409);
  await write(admin.patch(path+'/templates/'+template._id)).send({...note,message:'Updated reminder'}).expect(200);
  await admin.get(path+'/templates').expect(200).expect(({body})=>
    assert.deepEqual(body.data,[{...note,_id:template._id,message:'Updated reminder'}]));
  await write(target.agent.post(path+'/recipient')).send({email:address}).expect(403);
  await write(admin.post(path+'/recipient')).send({email:'missing-email@example.com'}).expect(404);
  const lookup=await write(admin.post(path+'/recipient')).send({email:' '+address.toUpperCase()+' '}).expect(200);
  assert.match(lookup.headers['cache-control'],/no-store/);
  assert.equal(lookup.body.data.name,target.row.fullName);
  assert.deepEqual(Object.fromEntries(lookup.body.data.internships.map((item:{id:string;completed:boolean})=>[item.id,item.completed])),{
    [String(completed._id)]:true,[String(ongoing._id)]:false,
  });
  assert.equal(lookup.body.data.exams[0].id,String(exam._id));

  const outboxCount=await models.emailOutbox.countDocuments();
  const supportCount=await models.supportMailMessages.countDocuments();
  const previousFetch=globalThis.fetch;
  const sentKeys:string[]=[];
  const batches:Array<{key:string;emails:Array<{from:string;to:string[];text:string;html:string}>}>=[];
  globalThis.fetch=async(url,options)=>{
    if(String(url)==='https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent'){
      const body=JSON.parse(String(options?.body));
      assert.equal(new Headers(options?.headers).get('x-goog-api-key'),'gemini-test-fixture');
      assert.equal(body.generationConfig.responseMimeType,'application/json');
      const prompt=body.contents[0].parts[0].text;
      const draftContext=JSON.parse(prompt);
      assert.equal(draftContext.activity?.title??null,draftContext.group?null:'Python');
      assert.ok(!prompt.includes(address));
      assert.ok(!prompt.includes(unrelated.row.email));
      assert.ok(!prompt.includes(target.row.fullName));
      if(prompt.includes('Check quota'))return Response.json({}, {status:429});
      return Response.json({candidates:[{finishReason:'STOP',content:{parts:[
        {thought:true,text:'Internal draft reasoning'},
        {text:JSON.stringify({subject:'Internship follow-up',message:'Thank you for completing the internship.'})},
      ]}}]});
    }
    if(String(url)===brevoUrl){
      const mail=JSON.parse(String(options?.body));
      assert.match(mail.headers.idempotencyKey,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      if(Array.isArray(mail.messageVersions)){
        const emails=mail.messageVersions.map((version:BrevoTestMail)=>readBrevoMail({...version,sender:mail.sender}));
        batches.push({key:mail.headers.idempotencyKey,emails});
        return Response.json({messageIds:emails.map((_:unknown,index:number)=>'batch-'+index)},{status:201});
      }
      sentKeys.push(mail.headers.idempotencyKey);
    }
    return previousFetch(url,options);
  };
  try{
    const activity={type:'internship',id:String(completed._id)};
    const draft=(await write(admin.post(path+'/draft')).send({email:address,activity,purpose:'Thank '+target.row.fullName+' for completing the course. Their email is '+address+'.'}).expect(200)).body.data;
    assert.equal(draft.subject,'Internship follow-up');
    await write(admin.post(path+'/draft')).send({email:address,activity,purpose:'Check quota'}).expect(429);
    assert.equal(sentKeys.length,0);
    const email={email:address,activity,subject:draft.subject,message:'Thanks for completing <Python>. **Well done** *student*!\n[View work](https://dinterns.online/student) https://example.com/a?b=1&c=2. [bad](javascript:alert(1))',requestId:'f73b17bc-2797-4af2-a8ea-46509fb8cb93'};
    await write(admin.post(path)).send({...email,activity:{type:'internship',id:String(foreign._id)}}).expect(404);
    await write(admin.post(path)).send(email).expect(200).expect(({body})=>assert.equal(body.data.sent,true));
    await write(admin.post(path)).send(email).expect(200);
    assert.equal(sentKeys.length,2);
    assert.equal(sentKeys[0],sentKeys[1]);
    const mail=delivered.at(-1)!;
    assert.equal(mail.from,'DInterns <info@dinterns.online>');
    assert.equal(mail.provider,'brevo');
    assert.deepEqual(mail.to,[address]);
    assert.ok(mail.text.includes('Hi '+target.row.fullName));
    assert.ok(mail.html.includes('&lt;Python&gt;'));
    assert.ok(mail.html.includes('<strong>Well done</strong> <em>student</em>!<br>'));
    assert.ok(mail.html.includes('href="https://example.com/a?b=1&amp;c=2"'));
    assert.ok(mail.html.includes('href="https://dinterns.online/student"'));
    assert.ok(!mail.html.includes('href="javascript:'));
    assert.ok(mail.text.includes('Well done student!\nView work (https://dinterns.online/student)'));
    const recipients=[{email:address,activity},{email:unrelated.row.email,activity:{type:'internship',id:String(foreign._id)}}];
    const {subject,message,requestId}=email;
    const batch={recipients,subject,message,requestId};
    await write(admin.post(path+'/batch')).send({...batch,recipients:[recipients[0],{email:address.toUpperCase()}]}).expect(400);
    await write(admin.post(path+'/batch')).send({...batch,recipients:[recipients[0],{email:unrelated.row.email,activity}]}).expect(404);
    assert.equal(batches.length,0);
    await write(admin.post(path+'/draft')).send({recipients,purpose:'Send a reminder to '+address+' and '+unrelated.row.email}).expect(200);
    assert.equal(batches.length,0);
    await write(admin.post(path+'/batch')).send(batch).expect(200).expect(({body})=>assert.equal(body.data.count,2));
    await write(admin.post(path+'/batch')).send(batch).expect(200);
    assert.deepEqual(batches[0].emails.map(item=>item.to),[[address],[unrelated.row.email]]);
    assert.ok(batches[0].emails.every(item=>item.from==='DInterns <info@dinterns.online>'));
    assert.ok(batches[0].emails.every(item=>item.html.includes('<strong>Well done</strong>')&&item.html.includes('<em>student</em>')&&item.html.includes('href="https://dinterns.online/student"')));
    assert.equal(batches[0].key,batches[1].key);
    assert.equal(await models.emailOutbox.countDocuments(),outboxCount);
    assert.equal(await models.supportMailMessages.countDocuments(),supportCount);
  }finally{globalThis.fetch=previousFetch;}
});

test('expired internships can be resumed with their existing draft and progress',async()=>{
  const person=await featureStudent('internship-resume','9812345745');
  const draft={certificateName:'Feature Student',taskLinks:['https://example.com/task1','https://example.com/task2'],linkedinPostLink:'https://example.com/offer'};
  const row=await models.enrollments.create({
    userId:person.row._id,applicationStatus:'approved',internshipStatus:workflow.stages.active,studentInternshipId:'DI/LIFE/000001',
    domainName:'Python',totalTasks:4,minimumRequiredTasks:2,deadlineAt:new Date(Date.now()-1000),
    taskDocumentAccessedAt:new Date(),submissionVersion:0,submissionDraft:draft,
  });
  const path='/api/student/enrollments/'+row._id;
  await other.get(path).expect(404);
  const expired=(await person.agent.get(path).expect(200)).body.data;
  assert.equal(expired.internshipStatus,workflow.stages.expired);
  assert.equal(Date.parse(expired.reapplyUntil)-Date.parse(expired.expiredAt),3*86_400_000);
  await write(person.agent.post(path+'/submissions')).send({...draft,taskLinks:[...draft.taskLinks,'https://example.com/task3'],confirmed:true}).expect(409);
  await write(person.agent.post('/api/payments/create-order')).send({enrollmentId:String(row._id)}).expect(409);
  await write(person.agent.post(path+'/reapply')).send({}).expect(200);
  await write(person.agent.post(path+'/reapply')).send({}).expect(409);
  const resumed=(await person.agent.get(path).expect(200)).body.data;
  assert.equal(resumed.internshipStatus,workflow.stages.active);
  assert.deepEqual(resumed.submissionDraft,draft);
  await write(person.agent.post(path+'/submissions')).send({...draft,confirmed:true}).expect(400);
  assert.ok(resumed.taskDocumentAccessedAt);
  assert.ok(Date.parse(resumed.deadlineAt)>Date.now()+27*86_400_000);
  assert.equal(resumed.reapplyUntil,undefined);
});

test('internship sweep sends four lifecycle emails and cleans expired work after three days',async()=>{
  const person=await featureStudent('internship-expire','9812345746');
  const day=86_400_000,deadline=new Date((Math.floor(Date.now()/day)+6)*day+9*3_600_000);
  const row=await models.enrollments.create({
    userId:person.row._id,applicationStatus:'approved',internshipStatus:workflow.stages.revision,studentInternshipId:'DI/LIFE/000002',
    domainName:'Python',deadlineAt:deadline,submissionStatus:'revision',
  });
  const retained=await models.enrollments.create({
    userId:person.row._id,applicationStatus:'approved',internshipStatus:workflow.stages.available,studentInternshipId:'DI/LIFE/000003',
    domainName:'Web',deadlineAt:deadline,submissionStatus:'approved',
  });
  const scope={enrollmentId:row._id};
  const submission=await models.submissions.create({...scope,userId:person.row._id,status:'revision',submissionVersion:1});
  await models.evaluations.create({submissionId:submission._id});
  await models.offerLetters.create(scope);
  const ticket=await models.tickets.create({...scope,ticketId:'LIFECYCLE-TICKET'});
  const thread=await models.conversations.create({ticketId:ticket._id});
  await models.messages.create({conversationId:thread._id,content:'A task support request'});
  const payment=await models.payments.create({...scope,userId:person.row._id,amountInPaise:9900,status:'paid'});
  const mailFilter={'mail.href':workflow.tracking(row._id),to:person.row.email};
  const sweep=(milliseconds:number)=>internshipLifecycle.runInternshipSweep(new Date(milliseconds),async()=>false);
  for(const offset of [-2*day,-day,-1000,0])await sweep(deadline.getTime()+offset);
  await sweep(deadline.getTime());
  const subjects=(await models.emailOutbox.find(mailFilter).sort({_id:1}).lean()).map(item=>item.subject);
  assert.deepEqual(subjects,['Your internship deadline is in 2 days','Your internship deadline is tomorrow','Your internship deadline is today','Your DInterns internship has expired']);
  await sweep(deadline.getTime()+3*day-1);
  assert.ok(await models.submissions.exists({_id:submission._id}));
  await sweep(deadline.getTime()+3*day);
  assert.equal(await models.enrollments.findById(row._id),null);
  assert.equal(await models.submissions.countDocuments(scope),0);
  assert.equal(await models.evaluations.countDocuments({submissionId:submission._id}),0);
  assert.equal(await models.offerLetters.countDocuments(scope),0);
  assert.equal(await models.tickets.countDocuments(scope),0);
  assert.equal(await models.messages.countDocuments({conversationId:thread._id}),0);
  assert.equal(await models.emailOutbox.countDocuments(mailFilter),0);
  assert.ok(await models.payments.exists({_id:payment._id}));
  assert.ok(await models.enrollments.exists({_id:retained._id}));
});

test('admin section dots only track new data and each admin has an independent read checkpoint',async()=>{
  const path='/api/admin/activity';
  await student.get(path).expect(403);
  const baseline=(await admin.get(path).expect(200)).body.data;
  assert.equal(baseline.sections.support,false);
  const another=await featureStudent('second-admin-indicators','9790001234');
  await models.users.updateOne({_id:another.row._id},{$set:{role:'admin'}});
  await models.tickets.create({ticketId:'NEW-ADMIN-ACTIVITY',subject:'New inbound support'});
  const first=(await admin.get(path).expect(200)).body.data;
  assert.equal(first.sections.support,true);
  await write(admin.patch(path)).send({section:'support',through:first.through}).expect(200);
  assert.equal((await admin.get(path).expect(200)).body.data.sections.support,false);
  assert.equal((await another.agent.get(path).expect(200)).body.data.sections.support,true);
  await models.tickets.create({ticketId:'ANOTHER-ADMIN-ACTIVITY',subject:'Another new support request'});
  assert.equal((await admin.get(path).expect(200)).body.data.sections.support,true);
});

test('coordinator credits each purchase once and removal preserves accrued commission',async()=>{
  const person=await featureStudent('commission-repeat','9790001235');
  const profile=await models.coordinatorApplications.findById(coordinatorApplicationId).lean();
  await models.referrals.create({userId:person.row._id,coordinatorId:profile?.userId,revision:0});
  const internship={_id:new mongoose.Types.ObjectId(),userId:person.row._id,amountInPaise:9900,testMode:true};
  const skill={...internship,_id:new mongoose.Types.ObjectId(),amountInPaise:2500};
  await models.referralRewards.collection.createIndex({userId:1,testMode:1,active:1},{unique:true,partialFilterExpression:{active:true}});
  await models.preparePayoutIndexes();
  await models.transaction(()=>creditReferral(internship,'internship'));
  await models.transaction(()=>creditReferral(skill,'skill'));
  await models.transaction(()=>creditReferral(skill,'skill'));
  const rewards=await models.referralRewards.find({userId:person.row._id,active:true}).lean();
  assert.deepEqual(Object.fromEntries(rewards.map(row=>[row.product,row.amountPaise])),{internship:1485,skill:225});
  const path='/api/admin/coordinators/'+coordinatorApplicationId;
  await write(admin.post(path+'/remove')).send({reason:'Coordinator assignment ended.'}).expect(200);
  const paused=(await coordinator.get('/api/coordinator').expect(200)).body.data;
  assert.ok(Date.parse(paused.reapplyUntil)>Date.now()+71*3600_000);
  assert.equal(paused.inviteCode,undefined);
  await coordinator.get('/api/coordinator/referrals').expect(403);
  await models.transaction(()=>creditReferral({...skill,_id:new mongoose.Types.ObjectId()},'skill'));
  assert.equal(await models.referralRewards.countDocuments({userId:person.row._id,active:true}),2);
  assert.equal((await admin.get(path+'/referrals').expect(200)).body.data.items[0].student.email,person.row.email);
  const previous=(await coordinator.get('/api/coordinator-application')).body.data;
  const {college,city,branch,year,motivation,linkedinProfile,promotionPlan,monthlySignups,weeklyHours,outreachSample}=previous;
  await write(coordinator.post('/api/coordinator-application')).send({college,city,branch,year,policyAccepted:true}).expect(400);
  await write(coordinator.post('/api/coordinator-application')).send({college,city,branch,year,motivation,linkedinProfile,promotionPlan,monthlySignups,weeklyHours,outreachSample,policyAccepted:true}).expect(201);
  const {sweepCoordinators}=await import('../src/coordinators.js');
  await sweepCoordinators(new Date(paused.reapplyUntil));
  assert.equal((await coordinator.get('/api/coordinator-application')).body.data.status,'pending');
  await write(admin.post(path+'/review')).send({decision:'approved'}).expect(200);
  const term=(await coordinator.get('/api/coordinator')).body.data;
  assert.ok(Date.parse(term.termEndsAt)>Date.now()+364*86400000);
  await sweepCoordinators(new Date(term.termEndsAt));
  assert.equal((await coordinator.get('/api/auth/me')).body.data.role,'student');
  assert.equal(await models.coordinatorApplications.exists({_id:coordinatorApplicationId}),null);

});

test('six calendar months of inactivity expire a coordinator exactly once, using legacy referral dates',async()=>{
  const {sweepCoordinators,referralDeadline}=await import('../src/coordinators.js');
  assert.equal(referralDeadline(new Date('2027-08-30T19:00:00Z')).toISOString(),'2028-02-28T19:00:00.000Z');
  const email='term@example.test';
  const user=await models.users.create({email,emailVerified:true,mobileNumber:'+919000011772',role:'coordinator',fullName:'Term Test'});
  const reviewedAt=new Date('2025-01-10T00:00:00Z'),createdAt=new Date('2025-04-12T00:00:00Z');
  const row=await models.coordinatorApplications.create({userId:user._id,reviewedAt,status:'approved',collegeKey:'terms'});
  await models.referrals.create({coordinatorId:user._id,userId:new mongoose.Types.ObjectId(),createdAt});
  const end=referralDeadline(createdAt);
  await sweepCoordinators(new Date(end.getTime()-1));
  assert.deepEqual((await models.coordinatorApplications.findById(row._id))?.inactivityEndsAt,end);
  await sweepCoordinators(end);
  await sweepCoordinators(end);
  assert.equal((await models.users.findById(user._id))?.role,'student');
  assert.equal(await models.referrals.countDocuments({coordinatorId:user._id}),0);
  assert.equal(await models.emailOutbox.countDocuments({to:email,subject:/Coordinator term/}),1);
});

test('expired coordinator profiles preserve unpaid live balances for settlement only',async()=>{
  const userId=new mongoose.Types.ObjectId(),now=new Date();
  await models.coordinatorApplications.create({userId,status:'approved',college:'Former college',collegeKey:'former',fullName:'Former',upiId:'former@bank',termEndsAt:now});
  await models.referrals.create({userId:new mongoose.Types.ObjectId(),coordinatorId:userId});
  await models.referralRewards.create({userId:new mongoose.Types.ObjectId(),paymentId:new mongoose.Types.ObjectId(),coordinatorId:userId,testMode:false,active:true,amountPaise:450,earnedAt:now});
  const {sweepCoordinators}=await import('../src/coordinators.js');
  await sweepCoordinators(now);
  const saved=await models.coordinatorApplications.findOne({userId}).lean();
  assert.equal(saved?.status,'settlement');
  assert.equal(saved?.college,undefined);
  assert.equal(await models.referrals.countDocuments({coordinatorId:userId}),0);
  assert.equal((await admin.get('/api/admin/coordinators?q=Former').expect(200)).body.data.total,0);
  assert.equal((await admin.get('/api/admin/coordinators?status=settlement&q=Former').expect(200)).body.data.total,1);
});

test('admins can delete a submitted internship, invalidate its certificate, and retain live receipts',async()=>{
  const student=await featureStudent('delete-internship','9812345753');
  const userId=student.row._id,studentInternshipId='DI/DEL/000071';
  const enrollment=await models.enrollments.create({userId,studentInternshipId,internshipStatus:workflow.stages.complete});
  const enrollmentId=enrollment._id;
  const earlier=await models.submissions.create({userId,enrollmentId,submissionVersion:1,status:'revision'});
  const submission=await models.submissions.create({userId,enrollmentId,submissionVersion:2,status:'approved'});
  const payment=await models.payments.create({userId,enrollmentId,status:'paid',testMode:false,amountInPaise:9900});
  const datePayment=await models.certificateDatePayments.create({userId,enrollmentId,status:'pending',testMode:false,amountInPaise:1900});
  const certificate=await models.certificates.create({userId,enrollmentId,certificateId:studentInternshipId,status:'issued'});
  const removed=await Promise.all([
    models.evaluations.create({submissionId:submission._id,decision:'approved'}),
    models.offerLetters.create({enrollmentId}),
    models.certificateVersions.create({enrollmentId,documentVersion:1}),
    models.reviews.create({userId,enrollmentId}),
    models.notifications.create({userId,href:workflow.tracking(enrollmentId)}),
    models.emailOutbox.create({to:student.row.email,mail:{href:workflow.tracking(enrollmentId)}}),
    models.paymentEvents.create({eventId:'delete-internship-test-event',paymentId:datePayment._id}),
  ]);
  const keep=await models.enrollments.create({userId,studentInternshipId:'DI/DEL/000072'});
  const path='/api/admin/submissions/'+submission._id;
  const payload={confirmInternshipId:studentInternshipId};
  await write(student.agent.delete(path)).send(payload).expect(403);
  await write(admin.delete(path)).send({confirmInternshipId:keep.studentInternshipId}).expect(400);
  await write(admin.delete(path)).send(payload).expect(409);
  assert.ok(await models.enrollments.exists({_id:enrollmentId}));
  await models.certificateDatePayments.updateOne({_id:datePayment._id},{$set:{status:'paid',testMode:true}});
  await write(api.post('/api/certificates/verify')).send({id:studentInternshipId}).expect(200)
    .expect(({body})=>assert.equal(body.data.status,'issued'));
  await write(admin.delete(path)).send(payload).expect(200).expect({data:{deleted:true}});
  await admin.get(path).expect(404);
  await student.agent.get('/api/student/enrollments/'+enrollmentId).expect(404);
  await write(api.post('/api/certificates/verify')).send({id:studentInternshipId}).expect(200).expect({data:{status:'invalid'}});
  for(const row of [enrollment,earlier,submission,datePayment,certificate,...removed]){
    const model=row.constructor as typeof models.users;
    assert.equal(await model.exists({_id:row._id}),null);
  }
  assert.ok(await models.payments.exists({_id:payment._id,status:'paid'}));
  assert.ok(await models.enrollments.exists({_id:keep._id}));
  assert.ok(await models.users.exists({_id:userId}));
  assert.ok(await models.retiredInternshipIds.exists({_id:internshipLifecycle.internshipIdFingerprint(studentInternshipId)}));
});

test('admin application deletion is restricted to rejected applications with matching confirmation',async()=>{
  const student=await featureStudent('delete-rejected','9812345754');
  const userId=student.row._id;
  const rejected=await models.enrollments.create({userId,studentInternshipId:'DI/DEL/000081',applicationStatus:'rejected'});
  const approved=await models.enrollments.create({userId,studentInternshipId:'DI/DEL/000082',applicationStatus:'approved'});
  const pending=await models.enrollments.create({userId,studentInternshipId:'DI/DEL/000083',applicationStatus:'pending'});
  const path='/api/admin/applications/';
  const notification=await models.notifications.create({userId,href:workflow.tracking(rejected._id)});
  const removedAudit=await models.audits.create({action:'application.reject',targetId:String(rejected._id)});
  const payload={confirmInternshipId:rejected.studentInternshipId};
  await write(student.agent.delete(path+rejected._id)).send(payload).expect(403);
  await write(admin.delete(path+rejected._id)).send({confirmInternshipId:approved.studentInternshipId}).expect(400);
  for(const row of [approved,pending]){
    await write(admin.delete(path+row._id)).send({confirmInternshipId:row.studentInternshipId}).expect(409);
    assert.ok(await models.enrollments.exists({_id:row._id}));
  }
  await write(admin.delete(path+rejected._id)).send(payload).expect(200).expect({data:{deleted:true}});
  await admin.get(path+rejected._id).expect(404);
  assert.equal(await models.notifications.exists({_id:notification._id}),null);
  assert.equal(await models.audits.exists({_id:removedAudit._id}),null);
  assert.ok(await models.users.exists({_id:userId}));
});

test('confirmed account deletion removes owned records and releases promo slots while preserving other users',async()=>{
  const target=await featureStudent('delete-target','9812345751'),unrelated=await featureStudent('delete-keep','9812345752');
  const id=target.row._id;
  const path='/api/admin/users/'+id;
  const enrollment=await models.enrollments.create({userId:id,studentInternshipId:'DI/DEL/000001'});
  const submission=await models.submissions.create({userId:id,enrollmentId:enrollment._id,submissionVersion:1});
  const payment=await models.payments.create({userId:id,enrollmentId:enrollment._id,status:'paid'});
  const examPayment=await models.examPayments.create({userId:id});
  const certificate=await models.certificates.create({userId:id,enrollmentId:enrollment._id,certificateId:'test-delete-cert'});
  const ticket=await models.tickets.create({userId:id,ticketId:'T-delete-owned'});
  const conversation=await models.conversations.create({userId:id,ticketId:ticket._id});
  const thread=await models.supportMailThreads.create({contact:target.row.email});
  const promo=await models.promos.create({code:'DELETE7',userIds:[id,unrelated.row._id],used:1,expiresAt:new Date(Date.now()+86_400_000)});
  const rows=await Promise.all([
    models.policies.create({userId:id}),
    models.evaluations.create({submissionId:submission._id}),
    models.offerLetters.create({enrollmentId:enrollment._id}),
    models.certificateVersions.create({enrollmentId:enrollment._id,userId:id,documentVersion:1}),
    models.paymentEvents.create({eventId:'event-delete-test',paymentId:payment._id}),
    models.examAttempts.create({userId:id}),models.examCertificates.create({userId:id,paymentId:examPayment._id,certificateId:'exam-delete-cert'}),
    models.reviews.create({userId:id,enrollmentId:enrollment._id}),
    models.messages.create({conversationId:conversation._id,senderId:unrelated.row._id,content:'Reply'}),
    models.notifications.create({userId:id}),models.emailOutbox.create({to:target.row.email,status:'pending'}),
    models.supportMailMessages.create({threadId:thread._id,to:[target.row.email]}),
    models.promoRedemptions.create({promoId:promo._id,userId:id,paymentId:payment._id}),
  ]);
  const keep=await models.tickets.create({userId:unrelated.row._id,ticketId:'T-delete-keep',phone:target.row.mobileNumber});
  await write(target.agent.delete(path)).send({confirmEmail:target.row.email}).expect(403);
  await write(admin.delete(path)).send({confirmEmail:unrelated.row.email}).expect(400);
  assert.ok(await models.users.exists({_id:id}));
  await write(admin.delete(path)).send({confirmEmail:target.row.email}).expect(200).expect({data:{deleted:true}});
  await target.agent.get('/api/auth/me').expect(401);
  for(const row of [target.row,enrollment,submission,payment,examPayment,certificate,ticket,conversation,thread,...rows]){
    const model=row.constructor as typeof models.users;
    assert.equal(await model.exists({_id:row._id}),null);
  }
  assert.ok(await models.tickets.exists({_id:keep._id}));
  assert.ok(await models.users.exists({_id:unrelated.row._id}));
  const updatedPromo=await models.promos.findById(promo._id);
  assert.equal(updatedPromo?.used,0);
  assert.deepEqual(updatedPromo?.userIds.map(String),[String(unrelated.row._id)]);
});
test('admins can change mail routing and register a compatible provider through environment settings',async()=>{
  const path='/api/admin/settings/mail';
  await student.get(path).expect(403);
  const initial=(await admin.get(path).expect(200)).body.data;
  assert.equal(initial.routes.verify,'resend');
  assert.equal(initial.routes.payments,'brevo');
  assert.deepEqual(initial.providers.find((provider:{id:string})=>provider.id==='relay'),{id:'relay',name:'Test relay',available:true});
  assert.ok(!JSON.stringify(initial).includes('relay-test-fixture'));
  await write(admin.patch(path)).send({revision:initial.revision,routes:{...initial.routes,info:'unknown'}}).expect(400);
  await write(admin.patch(path)).send({revision:initial.revision,routes:{info:'relay'}}).expect(400);
  const routes=Object.fromEntries(initial.categories.map((category:{id:string})=>[category.id,'relay']));
  const {queueAddressMail}=await import('../src/email.js');
  const {issueEmailOtp}=await import('../src/email-otp.js');
  const queued=await queueAddressMail('routing@example.com','info','Queued before routing change',{lines:['Routing test']},'support');
  await write(admin.patch(path)).send({revision:initial.revision,routes}).expect(200);
  await write(admin.patch(path)).send({revision:initial.revision,routes:initial.routes}).expect(409);
  const previousFetch=globalThis.fetch,subjects:string[]=[];
  globalThis.fetch=async(input,options)=>{
    if(String(input)!=='https://mail.example.com/emails')return previousFetch(input,options);
    assert.equal(new Headers(options?.headers).get('authorization'),'Bearer relay-test-fixture');
    const mail=JSON.parse(String(options?.body));
    subjects.push(mail.subject);
    return Response.json({id:'relay-message'});
  };
  try{
    await issueEmailOtp('reset','routing@example.com');
    await models.emailOutbox.updateOne({_id:queued._id},{$set:{nextAt:new Date(0)}});
    await deliverNextEmail();
    assert.deepEqual(subjects,['Reset your DInterns password','Queued before routing change']);
    assert.equal((await models.emailOutbox.findById(queued._id))?.provider,'relay');
    assert.equal((await models.emailOutbox.findById(queued._id))?.status,'sent');
    const failed=await queueAddressMail('failed@example.com','info','Rejected mail',{lines:['private mail body']});
    await models.emailOutbox.updateOne({_id:failed._id},{$set:{nextAt:new Date(0)}});
    globalThis.fetch=async()=>Response.json({message:'private provider response'},{status:403});
    await deliverNextEmail();
    const receipt=await models.coordinatorPayouts.create({emailStatus:'failed',emailTo:'receipt@example.com',reference:'private reference'});
    const failures='/api/admin/operations/health/email-failures';
    await supertest(createApp()).get(failures).expect(401);
    await admin.get(failures+'?page=0').expect(400);
    const details=(await admin.get(failures).expect(200)).body.data;
    assert.equal(details.items.find((item:{to:string})=>item.to==='failed@example.com').failureStatus,403);
    assert.ok(details.items.some((item:{to:string})=>item.to==='receipt@example.com'));
    assert.ok(!JSON.stringify(details).includes('private'));
    await models.coordinatorPayouts.deleteOne({_id:receipt._id});
    await models.emailOutbox.deleteOne({_id:failed._id});
  }finally{
    globalThis.fetch=previousFetch;
    await models.mailRoutingSettings.deleteOne({_id:'main'});
  }
});

test('only admins publish announcements and only active items appear publicly',async()=>{
  const path='/api/admin/updates';
  const active=async()=> (await api.get('/api/updates').expect(200)).body.data.items;
  const form={kind:'promotion',title:'Launch',body:'New labs',published:'true',frequency:'once',
    startsAt:new Date(Date.now()-10000).toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString()};
  await student.get(path).expect(403);
  await write(admin.post(path)).field({...form,alt:'Photo'}).attach('image',Buffer.from('broken'),'image.png').expect(415);
  await write(admin.post(path)).send({...form,expiresAt:form.startsAt}).expect(400);
  const id=(await write(admin.post(path)).field(form).expect(201)).body.data.id;
  assert.equal((await active())[0]._id,id);
  const url=path+'/'+id;
  await write(admin.patch(url)).send({...form,revision:1,published:'false'}).expect(200);
  assert.equal((await active()).length,0);
  await write(admin.patch(url)).send({...form,revision:1}).expect(409);
  await write(admin.patch(url)).send({...form,revision:2,startsAt:new Date(Date.now()+60000).toISOString()}).expect(200);
  assert.equal((await active()).length,0);
  await mongoose.connection.collection('site_updates').updateOne({_id:new mongoose.Types.ObjectId(id)},{$set:{startsAt:new Date(1),expiresAt:new Date(2)}});
  assert.equal((await active()).length,0);
  await write(admin.delete(url+'?revision=3')).expect(200);
});

test('announcement cleanup respects the seven-day boundary and retries failed image deletion',async t=>{
  const {siteUpdates,updateImageJobs,audits}=await import('../src/models.js');
  const {cleanExpiredUpdates}=await import('../src/retention.js');
  const now=new Date(),cutoff=now.getTime()-7*86400000;
  const expired=await siteUpdates.create({expiresAt:new Date(cutoff),imageId:'dinterns/updates/sample',body:'Old offer'});
  const draft=await siteUpdates.create({expiresAt:new Date(cutoff-1),published:false,body:'Old draft'});
  const keep=await siteUpdates.create({expiresAt:new Date(cutoff+1),body:'Keep'});
  await audits.create({action:'updates.post',targetId:String(expired._id)});
  let attempts=0;
  t.mock.method(cloud.uploader,'destroy',async(id:string)=>{
    assert.equal(id,expired.imageId);
    return {result:++attempts===1?'error':'ok'};
  });
  await cleanExpiredUpdates(now);
  assert.equal(await siteUpdates.countDocuments({_id:{$in:[expired._id,draft._id]}}),0);
  assert.equal(await audits.countDocuments({targetId:String(expired._id)}),0);
  assert.equal(await updateImageJobs.countDocuments({imageId:expired.imageId}),1);
  assert.ok(await siteUpdates.exists({_id:keep._id}));
  await siteUpdates.updateOne({_id:keep._id},{expiresAt:new Date(now.getTime()+60000)});
  await cleanExpiredUpdates(new Date(now.getTime()+1000));
  assert.equal(attempts,2);
  assert.equal(await updateImageJobs.countDocuments({imageId:expired.imageId}),0);
  assert.ok(await siteUpdates.exists({_id:keep._id}));
  await siteUpdates.deleteOne({_id:keep._id});
});

test('admin overview month filter shares IST boundaries across cards, charts and details',async()=>{
  const previous=new Date('2004-02-29T18:29:59.999Z');
  const selected=new Date('2004-02-29T18:30:00.000Z');
  const next=new Date('2004-03-31T18:30:00.000Z');
  const studentId=new mongoose.Types.ObjectId(),domainId=new mongoose.Types.ObjectId();
  const monthIds=await models.enrollments.create([previous,selected,next].map((applicationDate,index)=>({
    userId:studentId,domainId,applicationDate,approvedAt:next,applicationStatus:'approved',
    studentInternshipId:'DI/MONTH/'+index,applicationDetails:{fullName:'Month Fixture '+index},
  })));
  const [live,testPayment]=await models.portfolioPayments.create([
    {userId:studentId,amountInPaise:3900,refundAmount:900,status:'paid',testMode:false,verifiedAt:selected},
    {userId:studentId,amountInPaise:3900,status:'paid',testMode:true,verifiedAt:selected},
    {userId:studentId,amountInPaise:3900,status:'paid',testMode:false,verifiedAt:previous},
    {userId:studentId,amountInPaise:3900,status:'paid',testMode:false,verifiedAt:next},
  ]);
  const base='/api/admin/dashboard';
  const summary=(await admin.get(base+'?month=2004-03&paymentMode=live').expect(200)).body.data;
  const counts=Object.fromEntries(summary.stats.map(({id,value}:{id:string;value:number})=>[id,value]));
  assert.deepEqual(summary.trends.applications,[{_id:'2004-03-01',value:1}]);
  assert.deepEqual(summary.trends.users,summary.charts['Daily registrations']);
  assert.deepEqual(summary.trends.active,[]);
  assert.equal(counts.applications,1);
  assert.equal(counts['approved-applications'],1);
  assert.equal(counts['successful-payments'],1);
  assert.equal(counts.revenue,30);
  assert.deepEqual(summary.charts['Daily applications'],[{_id:'2004-03-01',value:1}]);
  assert.deepEqual(summary.charts['Daily revenue (₹)'],[{_id:'2004-03-01',value:30}]);
  const applications=(await admin.get(base+'/approved-applications?month=2004-03').expect(200)).body.data;
  assert.deepEqual(applications.map(({id}:{id:string})=>id),[String(monthIds[1]._id)]);
  const liveDetails=(await admin.get(base+'/successful-payments?month=2004-03').expect(200)).body.data;
  assert.deepEqual(liveDetails.map(({id}:{id:string})=>id),[String(live._id)]);
  const testDetails=(await admin.get(base+'/successful-payments?month=2004-03&paymentMode=test').expect(200)).body.data;
  assert.deepEqual(testDetails.map(({id}:{id:string})=>id),[String(testPayment._id)]);
  const all=(await admin.get(base+'?month=all').expect(200)).body.data;
  assert.equal(all.month,'all');
  assert.ok(all.trends.applications.some((row:{_id:string})=>row._id==='2004-03-01'));
  assert.ok(all.trends.users.every((row:{_id:string})=>/^\d{4}-\d{2}$/.test(row._id)));
  assert.ok(all.stats.find(({id}:{id:string})=>id==='applications').value>counts.applications);
  await admin.get(base+'?month=2004-13').expect(400);
});

test('college approvals allow two slots and reuse a released first slot',async()=>{
  const collection=models.coordinatorApplications.collection;
  await collection.createIndex({collegeKey:1},{unique:true,partialFilterExpression:{status:'approved'}});
  await models.prepareCoordinatorSlots();
  await models.prepareCoordinatorSlots();
  assert.equal((await collection.indexes()).some(i=>i.name==='collegeKey_1'),false);
  const people=await models.users.create([1,2,3].map(n=>({fullName:'College applicant '+n,email:'slots'+n+'@example.com',mobileNumber:'+91981234600'+n,passwordHash:'fixture'})));
  const rows=await models.coordinatorApplications.create(people.map(person=>({userId:person._id,college:'Same College',collegeKey:'same college',status:'pending'})));
  const approve=(n:number)=>write(admin.post('/api/admin/coordinators/'+rows[n]._id+'/review')).send({decision:'approved'});
  await approve(0).expect(200);
  await approve(1).expect(200);
  await approve(2).expect(409);
  assert.equal((await models.users.findById(people[2]._id))?.role,'student');
  await write(admin.post('/api/admin/coordinators/'+rows[0]._id+'/remove')).send({reason:'Term ended'}).expect(200);
  await approve(2).expect(200);
  assert.equal(await models.coordinatorApplications.countDocuments({collegeKey:'same college',status:'approved'}),2);
});

test('submission reviews queue one internship email per decision with feedback and the correct next step',async()=>{
  const person=await featureStudent('task-review-mail','9812345789');
  for(const [decision,action] of [['revision','Review and Revise Tasks'],['rejected','View Review Details'],['approved','Unlock Certificate']]){
    const enrollment=await models.enrollments.create({
      userId:person.row._id,studentInternshipId:'DI/MAIL/'+decision,domainName:'Python',
      internshipStatus:workflow.stages.reviewing,minimumRequiredTasks:2,
    });
    const submission=await models.submissions.create({enrollmentId:enrollment._id,userId:person.row._id,
      status:'pending',submissionVersion:1,taskLinks:['https://example.com/a','https://example.com/b','https://example.com/c']});
    await models.enrollments.updateOne({_id:enrollment._id},{$set:{latestSubmissionId:submission._id}});
    const path='/api/admin/submissions/'+submission._id+'/review';
    const input={decision,feedback:'Project feedback for '+decision,
      tasks:['Accepted','Accepted',decision==='approved'?'Accepted':decision==='revision'?'Needs Improvement':'Rejected'],
      ...(decision==='approved'?{performance:'Excellent'}:{})};
    await write(admin.post(path)).send(input).expect(200);
    await write(admin.post(path)).send(input).expect(409);
    const jobs=await models.emailOutbox.find({to:person.row.email,'mail.href':workflow.tracking(enrollment._id)}).lean();
    assert.equal(jobs.length,1);
    const [job]=jobs;
    assert.equal(job.sender,'internships');
    assert.equal(job.category,'internships');
    assert.equal(job.mail.action,action);
    assert.ok(job.mail.lines.join(' ').includes(input.feedback));
    const fields=Object.fromEntries(job.mail.details);
    assert.equal(fields['Internship ID'],enrollment.studentInternshipId);
    assert.equal(fields['Task 2'],input.tasks[1]);
    assert.equal(fields.Performance,input.performance);
  }
});

test('support timers stop on replies, close once and enforce a seven-day owner-only reopen window',async()=>{
  const {ticketDay,closeDueTickets}=await import('../src/ticket-lifecycle.js');
  const {agent,row}=await featureStudent('support-clock','9812345772');
  const input={category:'Other',subject:'Timed reply',description:'I need help with my account.'};
  const ticket=(await write(agent.post('/api/support/tickets')).send(input).expect(201)).body.data;
  const path='/api/support/tickets/'+ticket._id,staff='/api/admin/support/tickets/'+ticket._id;
  const reply={content:'Please check the dashboard.',closeDays:3};
  await write(agent.post(path+'/reply')).send(reply).expect(403);
  await write(admin.post(staff+'/reply')).send({...reply,closeDays:0}).expect(400);
  await write(admin.post(staff+'/reply')).send(reply).expect(201);
  const current=()=>models.tickets.findById(ticket._id).orFail();
  const scheduled=await current();
  assert.equal(scheduled.autoCloseAt-scheduled.autoCloseStartedAt,3*ticketDay);
  const mail=await models.emailOutbox.findOne({to:row.email}).orFail();
  assert.match(mail.mail.lines.join(' '),/3 days/);
  await write(agent.post(path+'/reply')).send({content:'I still need help.'}).expect(201);
  await closeDueTickets(scheduled.autoCloseAt,ticket._id);
  assert.equal((await current()).status,'In Progress');
  assert.equal((await current()).autoCloseAt,undefined);
  await write(admin.post(staff+'/reply')).send({...reply,closeDays:1}).expect(201);
  const deadline=new Date(Date.now()-500);
  await models.tickets.updateOne({_id:ticket._id},{$set:{autoCloseAt:deadline}});
  await closeDueTickets(deadline,ticket._id);
  await closeDueTickets(deadline,ticket._id);
  assert.equal((await current()).closedAt.getTime(),deadline.getTime());
  assert.equal(await models.emailOutbox.countDocuments({to:row.email}),3);
  await write(other.post(path+'/reopen')).send({}).expect(404);
  await write(agent.post(path+'/reopen')).send({}).expect(200);
  assert.equal((await current()).closedAt,undefined);
  await write(admin.post(staff+'/reply')).send({content:'Manual follow up'}).expect(201);
  assert.equal((await current()).autoCloseAt,undefined);
  await write(admin.post(staff+'/reply')).send({content:'Issue fixed',closeNow:true}).expect(201);
  assert.equal((await current()).status,'Closed');
  await models.tickets.updateOne({_id:ticket._id},{$set:{closedAt:new Date(Date.now()-7*ticketDay)}});
  await write(agent.post(path+'/reopen')).send({}).expect(409);
  await write(admin.patch(staff+'/status')).send({status:'Open',priority:'High'}).expect(409);

  const guest={...input,fullName:'Guest Student',email:'support-clock-guest@example.com'};
  const result=(await write(api.post('/api/contact')).send(guest).expect(201)).body.data;
  const target=await models.tickets.findOne({ticketId:result.ticketId}).orFail();
  await write(admin.post('/api/admin/support/tickets/'+target._id+'/reply')).send(reply).expect(201);
  const link=(await models.emailOutbox.findOne({to:guest.email}).orFail()).mail.href;
  const [id,proof]=link.split('#ticket=')[1].split('.');
  const follow=(action:string)=>write(api.post('/api/contact/follow-up')).send({id,proof,action,content:'Please follow up.'});
  await write(api.post('/api/contact/follow-up')).send({id,proof:'0'.repeat(64),action:'view'}).expect(404);
  await follow('reply').expect(200);
  assert.ok(await models.tickets.exists({_id:id,status:'In Progress',autoCloseAt:null}));
  await write(admin.patch('/api/admin/support/tickets/'+id+'/status')).send({status:'Closed',priority:'Normal'}).expect(200);
  await follow('reopen').expect(200);
  assert.ok(await models.tickets.exists({_id:id,status:'Open',closedAt:null}));
  const guestStatus='/api/admin/support/tickets/'+id+'/status';
  await write(admin.patch(guestStatus)).send({status:'Closed',priority:'Normal',reopenBlocked:true}).expect(200);
  assert.equal((await follow('view').expect(200)).body.data.reopenBlocked,true);
  await follow('reopen').expect(409);
  await follow('reply').expect(409);
  await write(admin.patch(guestStatus)).send({status:'Closed',priority:'High'}).expect(200);
  await follow('reopen').expect(409);
});

test('admin can close a reply without allowing the requester to reopen',async()=>{
  const {agent,row}=await featureStudent('support-final','9812345798');
  const ticket=(await write(agent.post('/api/support/tickets')).send({category:'Other',subject:'Final reply',description:'Please check this issue.'}).expect(201)).body.data;
  const path='/api/support/tickets/'+ticket._id,staff='/api/admin/support/tickets/'+ticket._id;
  const reply={content:'The issue has been resolved.',closeNow:true,reopenBlocked:true};
  await write(agent.post(path+'/reply')).send(reply).expect(403);
  await write(admin.post(staff+'/reply')).send({...reply,closeNow:false}).expect(400);
  await write(admin.post(staff+'/reply')).send(reply).expect(201);
  const data=(await agent.get(path).expect(200)).body.data;
  assert.equal(data.status,'Closed');
  assert.equal(data.reopenBlocked,true);
  const email=await models.emailOutbox.findOne({to:row.email,category:'support'}).orFail();
  assert.match(email.mail.lines.join(' '),/cannot be reopened/);
  assert.doesNotMatch(email.mail.action,/reopen/i);
  await write(agent.post(path+'/reopen')).send({}).expect(409);
  await write(admin.patch(staff+'/status')).send({status:'Open',priority:'Normal'}).expect(200);
  assert.equal((await agent.get(path)).body.data.reopenBlocked,undefined);
  await write(admin.patch(staff+'/status')).send({status:'Closed',priority:'Normal'}).expect(200);
  await write(agent.post(path+'/reopen')).send({}).expect(200);
});
