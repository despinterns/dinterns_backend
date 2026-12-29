import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import supertest from 'supertest';

test('manager controls shared outgoing addresses, staff access and dynamic delivery',async()=>{
  const mongo=await MongoMemoryReplSet.create({replSet:{count:1},binary:{version:'7.0.24'}});
  const origin='http://localhost:5173',password='TestOnly!Example98';
  Object.assign(process.env,{NODE_ENV:'test',FRONTEND_URL:origin,MONGODB_URI:mongo.getUri(),MONGODB_URI2:'',
    MAIL_DOMAIN:'company.test',RESEND_API_KEY:'mock',BREVO_API_KEY:'mock',MAIL_PROVIDERS_JSON:'[]',
    JWT_SECRET:'testing-access-only-000000000000000000',JWT_REFRESH_SECRET:'testing-refresh-only-000000000000000000'});
  const original=globalThis.fetch;
  try{
    const {createApp}=await import('../src/app.js'),models=await import('../src/models.js');
    await mongoose.connect(mongo.getUri());
    await Promise.all(models.models.map(model=>model.init()));
    const app=createApp(),admin=supertest.agent(app),employee=supertest.agent(app),student=supertest.agent(app);
    const write=(req:ReturnType<typeof admin.post>)=>req.set('Origin',origin).set('X-DInterns','web');
    async function login(agent:typeof admin,role:string,mobileNumber:string){
      const email=role+'@example.com';
      const user=await models.users.create({role,fullName:'Demo User',mobileNumber,email,emailVerified:true,passwordHash:bcrypt.hashSync(password,4)});
      await write(agent.post('/api/auth/login')).send({identifier:email,password}).expect(200);
      return String(user._id);
    }
    const boss=await login(admin,'admin','+919876540001');
    const staff=await login(employee,'employee','+919876540002');
    const learner=await login(student,'student','+919876540003');
    const directory='/api/admin/webmail',custom='/api/custom-mail',settings='/api/admin/settings/mail';
    await admin.get(directory).expect(403);
    await models.companyPayoutSettings.create({_id:'main',managerId:boss});
    await employee.get(directory).expect(403);
    await student.get(custom).expect(403);
    const draft={from:'team@company.test',to:'external@example.org',subject:'Welcome',message:'**Hello** *there* https://example.org',requestId:randomUUID()};
    await write(employee.post(custom)).send(draft).expect(403);
    const box={local:'team',accounts:[staff,boss],revision:0};
    await write(admin.post(directory)).send({...box,accounts:[learner]}).expect(400);
    await write(admin.post(directory)).send(box).expect(200);
    await write(admin.post(directory)).send({...box,revision:1}).expect(409);
    await write(admin.post(directory)).send({local:'second',accounts:[staff],revision:1}).expect(200);
    assert.deepEqual((await employee.get(custom)).body.data.addresses,['team@company.test','second@company.test']);
    assert.deepEqual((await admin.get(custom)).body.data.addresses,['team@company.test']);
    await write(employee.post(custom)).send({...draft,from:'team@another.test'}).expect(403);
    await write(employee.post(custom)).send({...draft,from:'info@company.test'}).expect(403);
    const sent:any[]=[];
    globalThis.fetch=async(input,init)=>{
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({id:'accepted',messageId:'<accepted@example.test>'});
    };
    await write(employee.post(custom)).send(draft).expect(200);
    assert.equal(sent[0].sender.email,draft.from);
    assert.match(sent[0].htmlContent,/<strong>Hello<\/strong>/);
    assert.match(sent[0].htmlContent,/<em>there<\/em>/);
    assert.match(sent[0].htmlContent,/href="https:\/\/example.org/);
    const {routes,senders,revision}=(await admin.get(settings)).body.data;
    routes.custom='resend';senders.passwordReset='team';
    await write(admin.patch(settings)).send({routes,revision,senders:{...senders,verify:'unknown'}}).expect(400);
    await write(admin.patch(settings)).send({routes,revision,senders}).expect(200);
    await write(admin.delete(directory)).send({local:'team',revision:3}).expect(409);
    const {issueEmailOtp}=await import('../src/email-otp.js');
    await issueEmailOtp('reset','reset@example.org');
    assert.match(sent[1].from,/team@company.test/);
    await write(admin.post(custom)).send({...draft,requestId:randomUUID()}).expect(200);
    assert.match(sent[2].from,/team@company.test/);
    await write(admin.patch(directory)).send({...box,accounts:[boss],revision:3}).expect(200);
    await write(employee.post(custom)).send(draft).expect(403);
    const ordered=(await admin.get(directory).expect(200)).body.data.mailboxes;
    assert.deepEqual(ordered.filter((item:any)=>!item.system).map((item:any)=>item.local),['team','second']);
    await write(admin.delete(directory)).send({local:'second',revision:4}).expect(200);
    assert.deepEqual((await employee.get(custom)).body.data.addresses,[]);
    await write(admin.delete(directory)).send({local:'support',revision:5}).expect(409);
    assert.equal(sent.length,3);
    const {sendMail}=await import('../src/email.js');
    for(const provider of ['resend','brevo']){
      await sendMail({to:draft.to,sender:'support',subject:'Re: question',fromLocal:'team',
        mail:{threadMessage:'message',lines:['Response']}},randomUUID(),provider);
    }
    assert.equal(sent[3].reply_to,'support@company.test');
    assert.equal(sent[4].replyTo.email,'support@company.test');
    const {eraseEmployee}=await import('../src/account-deletion.js');
    await write(admin.patch(directory)).send({...box,revision:5}).expect(200);
    await models.transaction(()=>eraseEmployee(staff,boss));
    const remaining=(await admin.get(directory)).body.data.mailboxes.find((item:any)=>item.local==='team');
    assert.deepEqual(remaining.accounts,[boss]);
    assert.ok(!JSON.stringify(await models.mailRoutingSettings.findById('main')).includes('@company.test'));
  }finally{
    globalThis.fetch=original;
    await mongoose.disconnect();
    await mongo.stop();
  }
});
