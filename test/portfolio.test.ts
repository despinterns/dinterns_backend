import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {Writable} from 'node:stream';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import {v2 as cloud,type UploadApiResponse} from 'cloudinary';
import {PDFArray,PDFDict,PDFDocument,PDFName,PDFString} from 'pdf-lib';
import supertest from 'supertest';

const origin='http://localhost:5173',password='PortfolioFixture!123';
Object.assign(process.env,{
  NODE_ENV:'test',MONGODB_URI:'mongodb://127.0.0.1/portfolio_fixture',PORTFOLIO_ENABLED:'true',PORTFOLIO_PURGE_MODE:'dry-run',
  PORTFOLIO_DB_BUDGET_BYTES:'0',PORTFOLIO_INTERNSHIP_REAPPLICATION:'disabled',
  JWT_SECRET:'test-portfolio-access-secret-with-at-least-32-characters',
  JWT_REFRESH_SECRET:'test-portfolio-refresh-secret-with-at-least-32-characters',
  FRONTEND_URL:origin,PAYU_ENV:'test',PAYU_MERCHANT_KEY:'',PAYU_MERCHANT_SALT:'',PAYU_CALLBACK_BASE_URL:'',
  RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'fixture-only',
  CLOUDINARY_CLOUD_NAME:'fixture-only',CLOUDINARY_API_KEY:'fixture-only',CLOUDINARY_API_SECRET:'fixture-only',
});
const {createApp}=await import('../src/app.js');
const m=await import('../src/models.js');
const {cleanFreePortfolios}=await import('../src/portfolio.js');
const {cleanPortfolioAssets}=await import('../src/portfolio-assets.js');
const {credentialOverrideCap,dayMs,enforcePortfolioCap,freeDeadline,newPortfolio,portfolioContent,portfolioPlans,portfolioRecordCap,portfolioState,
  portfolioViolations,yearsAfter}=await import('../src/portfolio-policy.js');
const api=supertest(createApp()),owner=supertest.agent(createApp()),another=supertest.agent(createApp());
const path='/api/student/portfolio';
const mutation=(call:ReturnType<typeof api.post>)=>call.set('Origin',origin).set('X-DInterns','web');
let mongo:MongoMemoryReplSet,ownerId:mongoose.Types.ObjectId,otherId:mongoose.Types.ObjectId;
const media=new Map<string,Buffer>(),removed:string[]=[];
const realUpload=cloud.uploader.upload_stream,realDestroy=cloud.uploader.destroy,realDownload=cloud.utils.private_download_url,realFetch=globalThis.fetch;
let resume:Buffer;

before(async()=>{
  mongo=await MongoMemoryReplSet.create({replSet:{count:1,storageEngine:'wiredTiger'},binary:{version:'7.0.24'}});
  await mongoose.connect(mongo.getUri(),{dbName:'portfolio_synthetic'});
  await Promise.all(m.models.map(model=>model.init()));
  [ownerId,otherId]=await Promise.all(['student','another'].map(async(name,index)=>{
    const email=name+'@example.test';
    const user=await m.users.create({fullName:'Private '+name,email,mobileNumber:'+91987654321'+index,passwordHash:await bcrypt.hash(password,4)});
    await mutation((index?another:owner).post('/api/auth/login')).send({identifier:email,password}).expect(200);
    return user._id;
  }));
  const document=await PDFDocument.create();document.addPage();resume=Buffer.from(await document.save());
  cloud.uploader.upload_stream=((options,callback)=>{
    const id=String(options.public_id),chunks:Buffer[]=[];
    return new Writable({
      write(chunk,_encoding,next){chunks.push(chunk);next();},
      final(next){
        const bytes=Buffer.concat(chunks);media.set(id,bytes);
        callback?.(undefined,{public_id:id,resource_type:options.resource_type,type:options.type,format:options.format,bytes:bytes.length} as UploadApiResponse);
        next();
      },
    });
  }) as typeof realUpload;
  cloud.uploader.destroy=(async(id:string)=>{
    removed.push(id);return {result:media.delete(id)?'ok':'not found'};
  }) as typeof realDestroy;
  cloud.utils.private_download_url=(id)=>'https://portfolio-fixture.example.test/'+encodeURIComponent(id);
  globalThis.fetch=async(input,options)=>{
    const url=String(input);
    if(!url.startsWith('https://portfolio-fixture.example.test/'))return realFetch(input,options);
    const item=media.get(decodeURIComponent(new URL(url).pathname.slice(1)));
    return item?new Response(new Uint8Array(item)):new Response(null,{status:404});
  };
});
after(async()=>{
  cloud.uploader.upload_stream=realUpload;cloud.uploader.destroy=realDestroy;cloud.utils.private_download_url=realDownload;globalThis.fetch=realFetch;
  await mongoose.disconnect();
  await mongo?.stop();
});

test('activation is explicit, ownership and private visibility are enforced, and publication uses an allowlist',async()=>{
  await api.get(path).expect(401);
  assert.equal((await owner.get(path).expect(200)).body.data.profile,null);
  assert.equal(await m.portfolios.countDocuments(),0);
  const responses=await Promise.all([mutation(owner.post(path+'/activate')),mutation(owner.post(path+'/activate'))]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,201]);
  const profile=responses[0].body.data.profile;
  assert.equal(profile.content.name,'');
  assert.equal(await m.portfolios.countDocuments(),1);
  const guest='/api/portfolios/'+profile.slug;
  await api.get(guest).expect(404).expect('Cache-Control',/no-store/);
  await api.get(guest+'/pdf').expect(404);
  await api.get(path+'/pdf').expect(401);
  await another.get(path+'/pdf').expect(404);
  await owner.get(path+'/pdf').expect(200).expect('Content-Type',/application\/pdf/);
  await another.get(guest).expect(404);
  await mutation(another.patch(path)).send({revision:0,content:{...profile.content,name:'Imposter'}}).expect(404);
  await mutation(owner.patch(path)).send({revision:0,tier:'paid',content:{...profile.content,name:'Imposter'}}).expect(400);
  await mutation(owner.post(path+'/visibility')).send({revision:0,published:true}).expect(400);
  const content={...profile.content,name:'Aarav Mehta',intro:'I build accessible web projects.',
    skills:[{label:'HTML',visible:true},{label:'Hidden skill',visible:false}],
    projects:[{title:'Campus Events Board',description:'Accessible event registration.',stack:'HTML, CSS',repo:'',demo:'',visible:true},
      {title:'Private project',description:'',stack:'',repo:'',demo:'',visible:false}],
    contacts:[{type:'email',label:'Email me',value:'private@example.test',visible:false}],
    profiles:[{label:'GitHub',url:'https://github.com/aarav-fixture',visible:true}]};
  let result=await mutation(owner.patch(path)).send({revision:0,content}).expect(200);
  await mutation(owner.patch(path)).send({revision:0,content}).expect(409);
  result=await mutation(owner.post(path+'/visibility')).send({revision:result.body.data.profile.revision,published:true}).expect(200);
  assert.equal(result.body.data.profile.slug,profile.slug);
  const publicResult=await api.get(guest).expect(200).expect('X-Robots-Tag','noindex, nofollow').expect('Cache-Control',/no-store/);
  assert.deepEqual(Object.keys(publicResult.body.data).sort(),['headline','intro','location','name','profiles','projects','skills']);
  assert.deepEqual(publicResult.body.data.skills,['HTML']);
  assert.equal(publicResult.body.data.projects.length,1);
  assert.ok(!JSON.stringify(publicResult.body).includes('private@'));
  const exported=await api.get(guest+'/pdf').expect(200)
    .expect('Content-Disposition',/DInterns-Portfolio\.pdf/).expect('Cache-Control',/no-store/);
  const document=await PDFDocument.load(exported.body);
  const links=document.getPages().flatMap(page=>{
    const annotations=page.node.lookupMaybe(PDFName.of('Annots'),PDFArray);
    return annotations?annotations.asArray().map(entry=>{
      const annotation=document.context.lookup(entry,PDFDict);
      return annotation.lookup(PDFName.of('A'),PDFDict).lookup(PDFName.of('URI'),PDFString).decodeText();
    }):[];
  });
  assert.ok(links.includes('https://github.com/aarav-fixture'));
  assert.ok(!links.some(link=>link.startsWith('mailto:')));
  const visible={...content,contacts:[{...content.contacts[0],visible:true}],sections:{...content.sections,projects:false}};
  result=await mutation(owner.patch(path)).send({revision:result.body.data.profile.revision,content:visible}).expect(200);
  const changed=(await api.get(guest).expect(200)).body.data;
  assert.equal(changed.contacts[0].value,'private@example.test');
  assert.equal(changed.projects,undefined);
  await mutation(owner.post(path+'/visibility')).send({revision:result.body.data.profile.revision,published:false}).expect(200);
  await api.get(guest).expect(404);
  await api.get(guest+'/pdf').expect(404);
});

test('plan limits, media gating, private resume downloads and replacement are enforced',async()=>{
  let {profile}= (await owner.get(path)).body.data;
  const content=profile.content;
  const patch=(content:unknown)=>mutation(owner.patch(path)).send({revision:profile.revision,content});
  await patch({...content,about:'x'.repeat(251)}).expect(400);
  await patch({...content,skills:Array.from({length:4},(_,i)=>({label:'Skill '+i,visible:true}))}).expect(400);
  await patch({...content,projects:Array.from({length:4},(_,i)=>({...content.projects[0],title:'Project '+i}))}).expect(400);
  await patch({...content,contacts:[{type:'whatsapp',label:'Message',value:'+919876543210',visible:true}]}).expect(400);
  await patch({...content,profiles:[{label:'Unsafe',url:'javascript:alert(1)',visible:true}]}).expect(400);
  await patch({...content,profiles:[{label:'Custom',url:'https://example.test/u',visible:true}]}).expect(400);
  await patch({...content,showResume:true}).expect(400);
  const upload=(kind:string,file:Buffer,filename:string)=>mutation(owner.post(path+'/assets/'+kind+'?revision='+profile.revision)).attach('file',file,filename);
  await upload('avatar',Buffer.from('bad'),'fixture.png').expect(403);
  await upload('resume',Buffer.from('bad'),'fixture.pdf').expect(415);
  profile=(await upload('resume',resume,'fixture.pdf').expect(200)).body.data.profile;
  const guest='/api/portfolios/'+profile.slug;
  const guestPdf=guest+'/assets/resume';
  const firstAsset=(await m.portfolios.findOne({userId:ownerId}).lean())!.assets.resume.id;
  await api.get(guestPdf).expect(404);
  await owner.get(path+'/assets/resume').expect(200);
  profile=(await mutation(owner.post(path+'/visibility')).send({revision:profile.revision,published:true}).expect(200)).body.data.profile;
  await api.get(guestPdf).expect(404);
  profile=(await patch({...profile.content,showResume:true}).expect(200)).body.data.profile;
  await api.get(guestPdf).expect(200).expect('Content-Disposition',/attachment/).expect('Cache-Control',/no-store/);
  profile=(await upload('resume',resume,'updated.pdf').expect(200)).body.data.profile;
  assert.equal(profile.content.showResume,false);
  await api.get(guestPdf).expect(404);
  await cleanPortfolioAssets(new Date(Date.now()+1000));
  assert.ok(removed.includes(firstAsset));
  assert.equal(media.size,1);
});

test('credentials use three issued sources, omit review-locked exams and revoke guest visibility immediately',async()=>{
  const issued=new Date(),enrollmentId=new mongoose.Types.ObjectId();
  const pin={userId:ownerId,issueDate:issued,candidateName:'Private credential name',status:'issued'};
  const enrolledPayment=await m.payments.create({enrollmentId,userId:ownerId,status:'paid',testMode:true});
  const examPayment=await m.examPayments.create({userId:ownerId,status:'paid',testMode:true});
  const labPayment=await m.labPayments.create({userId:ownerId,status:'paid',testMode:true});
  const internship=await m.certificates.create({...pin,enrollmentId,certificateId:'DI/FE/123456',paymentId:enrolledPayment._id,domainName:'Frontend Development'});
  await m.examCertificates.create({...pin,certificateId:'DI/EXAM/1234567890ABCDEF',paymentId:examPayment._id,testMode:true,examName:'JavaScript',requiresSiteReview:true});
  await m.labCertificates.create({...pin,certificateId:'DI/LAB/1234567890ABCDEFFEDC',paymentId:labPayment._id,testMode:true,domainName:'Frontend Lab',attemptId:new mongoose.Types.ObjectId()});
  await m.certificates.create({...pin,userId:otherId,enrollmentId:new mongoose.Types.ObjectId(),certificateId:'DI/FE/123457',paymentId:enrolledPayment._id,domainName:'Other Student'});
  let {profile,canClaim}= (await owner.get(path)).body.data;
  assert.equal(canClaim,false);
  await mutation(owner.post(path+'/claim-internship')).send({revision:profile.revision}).expect(403);
  const approved=await m.submissions.create({userId:ownerId,enrollmentId,taskLinks:['https://github.com/student/project'],status:'approved',submissionVersion:1});
  await m.enrollments.create({_id:enrollmentId,userId:ownerId,studentInternshipId:internship.certificateId,domainName:'Frontend',
    internshipStatus:'Certificate Available',certificatePaymentStatus:'paid',certificateStatus:'issued',submissionStatus:'approved',latestSubmissionId:approved._id});
  const imported=(await owner.get(path+'/approved-projects').expect(200)).body.data;
  assert.equal(imported[0].repo,'https://github.com/student/project');
  assert.equal(imported[0].visible,false);
  const select=async(all:boolean,ids:string[])=>{
    profile=(await mutation(owner.patch(path)).send({revision:profile.revision,content:{...profile.content,credentials:{all,ids}}}).expect(200)).body.data.profile;
  };
  await select(true,[]);
  const guest='/api/portfolios/'+profile.slug;
  const list=async()=> (await api.get(guest+'/credentials').expect(200)).body.data.items;
  assert.deepEqual((await list()).map((row:{type:string})=>row.type).sort(),['internship','lab']);
  await m.reviews.create({enrollmentId,userId:ownerId,kind:'site'});
  assert.deepEqual((await list()).map((row:{type:string})=>row.type).sort(),['exam','internship','lab']);
  assert.deepEqual(Object.keys((await list())[0]).sort(),['id','issueDate','name','type']);
  profile=(await mutation(owner.patch(path)).send({revision:profile.revision,content:{...profile.content,credentials:{
    all:true,ids:[],order:[internship.certificateId],
  }}}).expect(200)).body.data.profile;
  assert.equal((await list())[0].id,internship.certificateId);
  await select(false,[internship.certificateId,'DI/FE/123457']);
  assert.deepEqual((await list()).map((row:{id:string})=>row.id),[internship.certificateId]);
  const certificateExport=await api.get(guest+'/pdf').expect(200);
  const certificateDocument=await PDFDocument.load(certificateExport.body);
  const expectedLink='https://dinterns.online/verify-certificate?id='+encodeURIComponent(internship.certificateId);
  const exportedLinks=certificateDocument.getPages().flatMap(page=>
    page.node.lookupMaybe(PDFName.of('Annots'),PDFArray)?.asArray().map(entry=>
      certificateDocument.context.lookup(entry,PDFDict).lookup(PDFName.of('A'),PDFDict).lookup(PDFName.of('URI'),PDFString).decodeText())??[]);
  assert.deepEqual(exportedLinks.filter(link=>link.includes('/verify-certificate?')),[expectedLink]);
  await select(true,[internship.certificateId]);
  assert.equal((await list()).length,2);
  await m.labPayments.updateOne({_id:labPayment._id},{$set:{status:'refunded'}});
  assert.deepEqual((await list()).map((row:{type:string})=>row.type),['exam']);
  await m.enrollments.updateOne({_id:enrollmentId},{$set:{internshipStatus:'Completed',completedAt:issued}});
  profile=(await mutation(owner.post(path+'/claim-internship')).send({revision:profile.revision}).expect(200)).body.data.profile;
  const expiry=new Date(profile.state.deadline);
  assert.equal(expiry.getUTCFullYear(),issued.getUTCFullYear()+1);
  await mutation(owner.post(path+'/claim-internship')).send({revision:profile.revision}).expect(409);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlMK0UAAAAASUVORK5CYII=','base64');
  await mutation(owner.post(path+'/assets/avatar?revision='+profile.revision)).attach('file',png,'avatar.png').expect(200);
  await api.get(guest).expect(200);
  await m.certificates.updateOne({_id:internship._id},{$set:{status:'revoked'}});
  await api.get(guest).expect(404);
  await api.get(guest+'/assets/avatar').expect(404);
});

test('90-day inactivity, exact 72-hour restore, idempotent notice and dry-run/purge only affect portfolio data',async()=>{
  let profile=(await mutation(another.post(path+'/activate')).expect(201)).body.data.profile;
  profile=(await mutation(another.patch(path)).send({revision:profile.revision,content:{...profile.content,name:'Private draft'}}).expect(200)).body.data.profile;
  const deadline=new Date(Date.now()-1000);
  await m.portfolios.updateOne({userId:otherId},{$set:{lastOwnerAt:new Date(deadline.getTime()-90*dayMs),freeDeadline:deadline}});
  assert.equal((await another.get(path).expect(200)).body.data.profile.state.status,'inactive');
  await cleanFreePortfolios(new Date());
  await cleanFreePortfolios(new Date());
  assert.equal(await m.notifications.countDocuments({userId:otherId,href:'/student/portfolio'}),1);
  const expired=await cleanFreePortfolios(new Date(deadline.getTime()+3*dayMs));
  assert.equal(expired.purgeCandidates,1);
  assert.ok(await m.portfolios.exists({userId:otherId}));
  profile=(await mutation(another.post(path+'/restore')).send({revision:profile.revision}).expect(200)).body.data.profile;
  assert.equal(profile.published,false);
  assert.equal(profile.content.name,'Private draft');
  await m.portfolios.updateOne({userId:otherId},{$set:{freeDeadline:new Date(Date.now()-3*dayMs-1000)}});
  await mutation(another.post(path+'/restore')).send({revision:profile.revision}).expect(409);
  assert.equal((await cleanFreePortfolios(new Date(),true)).removed,1);
  assert.ok(await m.users.exists({_id:otherId}));
  assert.ok(await m.certificates.exists({userId:otherId}));
  assert.ok(await m.portfolios.exists({userId:ownerId}));
});

test('approved coordinators automatically use No Restriction and keep their portfolio through Free-plan cleanup',async()=>{
  const admin=supertest.agent(createApp());
  const email='portfolio-admin@example.test';
  await m.users.create({fullName:'Portfolio Admin',role:'admin',email,mobileNumber:'+919876543229',passwordHash:await bcrypt.hash(password,4)});
  await mutation(admin.post('/api/auth/login')).send({identifier:email,password}).expect(200);
  const created=await mutation(another.post(path+'/activate')).expect(201);
  const profile=created.body.data.profile;
  await m.portfolios.updateOne({userId:otherId},{$set:{freeDeadline:new Date(Date.now()-4*dayMs)}});
  const application=await m.coordinatorApplications.create({userId:otherId,status:'pending',collegeKey:'portfolio-college'});
  const review='/api/admin/coordinators/'+application._id;
  await mutation(admin.post(review+'/review')).send({decision:'approved',feedback:''}).expect(200);
  const unlocked=(await another.get(path).expect(200)).body.data;
  assert.equal(unlocked.coordinatorBenefit,true);
  assert.deepEqual(unlocked.profile.state,{tier:'paid',status:'active'});
  assert.equal(unlocked.profile.slug,profile.slug);
  const content={...profile.content,name:'College Coordinator',about:'A'.repeat(1200)};
  const saved=(await mutation(another.patch(path)).send({revision:unlocked.profile.revision,content}).expect(200)).body.data.profile;
  await mutation(another.post(path+'/visibility')).send({revision:saved.revision,published:true}).expect(200);
  const guest='/api/portfolios/'+saved.slug;
  await api.get(guest).expect(200);
  const notices={userId:otherId,title:'Your portfolio is inactive'};
  const noticeCount=await m.notifications.countDocuments(notices);
  assert.deepEqual(await cleanFreePortfolios(new Date(),true),{purgeCandidates:0,removed:0});
  assert.equal(await m.notifications.countDocuments(notices),noticeCount);
  assert.equal((await m.portfolios.findOne({userId:otherId}).lean())?.paidUntil,undefined);
  await mutation(admin.post(review+'/remove')).send({reason:'Coordinator term completed'}).expect(200);
  const {sweepCoordinators}=await import('../src/coordinators.js');
  const deadline=(await another.get('/api/coordinator').expect(200)).body.data.reapplyUntil;
  await sweepCoordinators(new Date(Date.parse(deadline)-1));
  assert.equal((await another.get('/api/auth/me')).body.data.role,'coordinator');
  await sweepCoordinators(new Date(deadline));
  assert.equal((await another.get('/api/auth/me')).body.data.role,'student');
  await api.get(guest).expect(404);
  const reverted=(await another.get(path).expect(200)).body.data.profile;
  assert.equal(reverted.state.tier,'free');
  assert.equal(reverted.state.status,'active');
  assert.equal(reverted.content.about,content.about.slice(0,250));
  assert.equal(reverted.violations.length,0);
});

test('term boundaries, payment grant isolation, and serialized cap',async()=>{
  const now=new Date('2028-02-29T12:00:00Z'),year=yearsAfter(now,1),paid=yearsAfter(now,3);
  assert.equal(year.toISOString(),'2029-02-28T12:00:00.000Z');
  assert.equal(paid.toISOString(),'2031-02-28T12:00:00.000Z');
  assert.equal(portfolioState({tier:'paid',paidUntil:paid,internshipClaim:{certificateId:'x',until:year}},now).tier,'paid');
  assert.equal(portfolioState({tier:'paid',paidUntil:paid},paid).status,'expired');
  assert.equal(portfolioState({tier:'internship',internshipClaim:{certificateId:'x',until:year}},year).status,'expired');
  const due=freeDeadline(now);
  assert.equal(portfolioState({tier:'free',freeDeadline:due},new Date(+due-1)).status,'active');
  assert.equal(portfolioState({tier:'free',freeDeadline:due},due).status,'inactive');
  assert.equal(portfolioState({tier:'free',freeDeadline:due},new Date(+due+3*dayMs)).status,'expired');
  for(let replay=0;replay<2;replay++){
    await mutation(owner.post(path+'/payment/verify')).send({success:true,amount:3900}).expect(404);
    await api.post('/api/payments/webhook').set('Content-Type','application/json').send('{"event":"payment.captured","portfolioSuccess":true}').expect(400);
  }
  assert.equal((await m.portfolios.findOne({userId:ownerId}).lean())?.paidUntil,undefined);
  assert.doesNotThrow(()=>enforcePortfolioCap({data:'x'.repeat(portfolioRecordCap-100)}));
  assert.throws(()=>enforcePortfolioCap({data:'x'.repeat(portfolioRecordCap)}),/storage limit/);
});

test('measure synthetic portfolio growth across all tiers',async()=>{
  const fixtures=mongoose.connection.db!.collection('portfolio_storage_sizing');
  await fixtures.createIndex({userId:1},{unique:true});
  await fixtures.createIndex({slug:1},{unique:true});
  await fixtures.createIndex({freeDeadline:1,_id:1},{partialFilterExpression:{tier:'free'}});
  const fixtureCount=100,measure:Record<string,number>={};
  for(const tier of ['free','internship','paid'] as const){
    const limit=portfolioPlans[tier];
    const content=portfolioContent.parse({...newPortfolio(),name:'Aarav Mehta',headline:'Frontend Developer',intro:'I build accessible web projects.',
      location:'Delhi, India',about:'I build accessible interfaces with tests and clear documentation. '.repeat(40).slice(0,limit.about),
      skills:Array.from({length:limit.skills},(_,i)=>({label:'Technical skill '+i,visible:true})),
      projects:Array.from({length:limit.projects},(_,i)=>({title:'Campus web project '+i,description:'A responsive project built for a student club. '.repeat(4),stack:'HTML, CSS, JavaScript',repo:'https://github.com/aarav-fixture/project-'+i,demo:'https://example.test/projects/'+i,visible:true})),
      contacts:Array.from({length:limit.contacts},(_,i)=>i===0?{label:'Email',type:'email',value:'demo@example.test',visible:false}:i===1?{label:'Phone',type:'phone',value:'+919876543210',visible:false}:{label:'Web contact '+i,type:'custom',value:'https://example.test/contact/'+i,visible:false}),
      profiles:Array.from({length:limit.profiles},(_,i)=>({label:'Profile '+i,url:i===0?'https://github.com/aarav-fixture':i===1?'https://linkedin.com/in/aarav-fixture':'https://example.test/people/aarav/'+i,visible:true})),
      credentials:{all:tier!=='free',ids:Array.from({length:credentialOverrideCap},(_,i)=>'DI/FE/'+String(i).padStart(6,'0'))},
    });
    assert.deepEqual(portfolioViolations(content,tier),[]);
    const rows=Array.from({length:fixtureCount},(_,index)=>{
      const userId=new mongoose.Types.ObjectId(),_id=new mongoose.Types.ObjectId(),now=new Date();
      return {_id,userId,tier,slug:String(_id),revision:1,published:index%2===0,lastOwnerAt:now,createdAt:now,updatedAt:now,
        ...(tier==='free'?{freeDeadline:freeDeadline(now)}:tier==='paid'?{paidUntil:yearsAfter(now,3)}:{internshipClaim:{certificateId:'DI/FE/123456',until:yearsAfter(now,1)}}),content,
        assets:{resume:{id:'dinterns/portfolio/00000000-0000-0000-0000-000000000000.pdf',format:'pdf'}}};
    });
    for(const row of rows)enforcePortfolioCap(row);
    measure[tier]=Math.round(rows.reduce((sum,row)=>sum+mongoose.mongo.BSON.calculateObjectSize(row),0)/fixtureCount);
    await fixtures.insertMany(rows);
  }
  await mongoose.connection.db!.admin().command({fsync:1});
  const stats=await mongoose.connection.db!.command({collStats:fixtures.collectionName});
  assert.equal(stats.count,300);
  assert.ok(stats.totalIndexSize>0);
  console.log('Portfolio sizing',JSON.stringify({profiles:stats.count,averageBsonByTier:measure,logicalBytes:stats.size,indexBytes:stats.totalIndexSize,
    allocatedCollectionBytes:stats.storageSize}));
});
