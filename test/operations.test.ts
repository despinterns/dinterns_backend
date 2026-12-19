import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import supertest from 'supertest';
import {TOTP} from 'otpauth';

test('admin controls, opt-in authenticator, isolated sharing and reminder deduplication',async()=>{
  const mongo=await MongoMemoryReplSet.create({replSet:{count:1},binary:{version:'7.0.24'}});
  const origin='http://localhost:5173',password='TestOnly!Example98';
  Object.assign(process.env,{NODE_ENV:'test',FRONTEND_URL:origin,MONGODB_URI:mongo.getUri(),MONGODB_URI2:'',
    CLOUDINARY_CLOUD_NAME:'',CLOUDINARY_API_KEY:'',CLOUDINARY_API_SECRET:'',
    LINKEDIN_CLIENT_ID:'test-id',LINKEDIN_CLIENT_SECRET:'test-secret',
    JWT_SECRET:'testing-access-only-000000000000000000',JWT_REFRESH_SECRET:'testing-refresh-only-000000000000000000'});
  const original=globalThis.fetch;
  try{
    const {createApp}=await import('../src/app.js'),models=await import('../src/models.js');
    const {runInternshipSweep,stages}=await import('../src/internship-lifecycle.js');
    await mongoose.connect(mongo.getUri());
    await Promise.all(models.models.map(model=>model.init()));
    const app=createApp(),admin=supertest.agent(app),student=supertest.agent(app),fresh=supertest.agent(app);
    const write=(req:ReturnType<typeof admin.post>)=>req.set('Origin',origin).set('X-DInterns','web');
    const create=(role:string,mobileNumber:string)=>models.users.create({role,fullName:'Demo User',mobileNumber,email:role+'@example.com',emailVerified:true,passwordHash:bcrypt.hashSync(password,4)});
    await create('admin','+919876540001');
    const owner=await create('student','+919876540002');
    const login=(agent:typeof admin,role:string,factor?:string)=>write(agent.post('/api/auth/login')).send({identifier:role+'@example.com',password,factor});
    await login(admin,'admin').expect(200);
    await login(student,'student').expect(200);
    const picker='/api/admin/notification-recipients';
    await student.get(picker).expect(403);
    await admin.get(picker+'/options').expect(200).expect(({body})=>assert.ok(body.data.progress.length));
    await admin.get(picker+'?role=student&q=demo').expect(200).expect(({body})=>{
      assert.equal(body.data.total,1);
      assert.equal(body.data.items[0]._id,String(owner._id));
    });
    await admin.get('/api/admin/send-mail/recipients?role=admin&all=1').expect(200)
      .expect(({body})=>assert.deepEqual(body.data,['admin@example.com']));
    const member=await create('coordinator','+919876540003');
    await admin.get(picker+'?role=coordinator&all=1').expect(200)
      .expect(({body})=>assert.deepEqual(body.data,[{email:member.email,_id:String(member._id)}]));
    await admin.get(picker+'?role=student&progress=tasks-due').expect(200).expect(({body})=>assert.equal(body.data.total,0));
    const notice={title:'Selective notice',body:'Hello',userIds:[owner._id,member._id,member._id]};
    await write(student.post(picker+'/send')).send(notice).expect(403);
    await write(admin.post(picker+'/send')).send(notice).expect(201).expect(({body})=>assert.equal(body.data.recipients,2));
    await models.users.updateOne({_id:member._id},{accountStatus:'suspended'});
    await admin.get(picker+'?role=coordinator&all=1').expect(200).expect(({body})=>assert.deepEqual(body.data,[]));
    await write(admin.post(picker+'/send')).send(notice).expect(409);
    const delivered=await models.notifications.find({title:notice.title,popup:true}).lean();
    assert.deepEqual(delivered.map(row=>String(row.userId)).sort(),[String(owner._id),String(member._id)].sort());
    const control='/api/admin/operations',security='/api/admin/security';
    await student.get(control+'/health').expect(403);
    await student.get(security).expect(403);
    await admin.get(control+'/health').expect(200).expect(({body})=>{
      assert.equal(body.data.services[1].status,'Online');
      assert.ok(!JSON.stringify(body).includes('test-secret'));
    });
    const toggle=(feature:string,enabled:boolean)=>write(admin.patch(control+'/maintenance')).send({feature,enabled}).expect(200);
    await toggle('internships',true);
    await student.get('/api/internships').expect(503);
    await student.get('/api/auth/me').expect(200);
    await toggle('site',true);
    await student.get('/api/student/profile').expect(503);
    await admin.get(control+'/maintenance').expect(200);
    await toggle('site',false);
    await student.get('/api/internships').expect(503);
    await toggle('internships',false);
    await student.get('/api/internships').expect(200);
    const setup=(await write(admin.post(security)).send({action:'setup',password}).expect(200)).body.data;
    const otp=new TOTP({secret:setup.secret});
    const enabled=(await write(admin.post(security)).send({action:'enable',password,code:otp.generate()}).expect(200)).body.data;
    await login(fresh,'admin').expect(200).expect(({body})=>assert.equal(body.data.factorRequired,true));
    await fresh.get('/api/auth/me').expect(401);
    const next=otp.generate({timestamp:Date.now()+30000});
    await login(fresh,'admin',next).expect(200);
    await fresh.get('/api/auth/me').expect(200);
    await login(admin,'admin',next).expect(401);
    await login(admin,'admin',enabled.recovery).expect(200);
    await fresh.get('/api/auth/me').expect(401);
    const post='I completed a DInterns internship. #DInterns';
    const start=await write(student.post('/api/linkedin/start')).send({text:post}).expect(200);
    const state=new URL(start.body.data.url).searchParams.get('state');
    let count=0;
    globalThis.fetch=async(url,init)=>{
      if(String(url).endsWith('/accessToken'))return Response.json({access_token:'fixture'});
      if(String(url).endsWith('/userinfo'))return Response.json({sub:'member'});
      assert.equal(String(url),'https://api.linkedin.com/v2/ugcPosts');
      assert.equal(JSON.parse(String(init?.body)).specificContent['com.linkedin.ugc.ShareContent'].shareCommentary.text,post);
      count++;return new Response(null,{status:201});
    };
    const publish=()=>write(student.post('/api/linkedin/publish')).send({state,code:'demo'});
    await publish().expect(200);await publish().expect(409);assert.equal(count,1);
    const now=new Date(Date.now()+49*3600000);
    await models.enrollments.create({applicationStatus:'approved',userId:owner._id,studentInternshipId:'fixture',domainName:'Web',submissionStatus:'approved',internshipStatus:stages.payment});
    await runInternshipSweep(now,async()=>false);
    await runInternshipSweep(now,async()=>false);
    assert.equal(await models.emailOutbox.countDocuments({to:owner.email,sender:'internships'}),1);
  }finally{globalThis.fetch=original;await mongoose.disconnect();await mongo.stop();}
});
