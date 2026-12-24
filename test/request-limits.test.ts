import {test} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import supertest from 'supertest';
import {accountTraffic} from '../src/request-limits.js';

test('throttling isolates accounts and actions and ignores query, case and resource changes',async()=>{
  const app=express();
  let account='first';
  app.use((req,_res,next)=>{
    req.account={_id:account} as typeof req.account;
    next();
  },accountTraffic,(_req,res)=>res.sendStatus(204));
  const api=supertest(app);
  for(let i=0;i<10;i++)await api.post('/api/student/virtual-labs/'+i+'/submit?x='+i).expect(204);
  const blocked=await api.post('/API/student/virtual-labs/other/SUBMIT/').expect(429);
  assert.ok(blocked.body.error.retryAfterSeconds>0);
  assert.equal(Number(blocked.headers['retry-after']),blocked.body.error.retryAfterSeconds);
  await api.patch('/api/student/virtual-labs/other/draft').expect(204);
  await api.get('/api/account/card').expect(204);
  for(let i=0;i<10;i++)await api.post('/api/payments/create-order').expect(204);
  await api.post('/api/payments/create-order').expect(429);
  await api.post('/api/payments/exam/order').expect(204);
  await api.post('/api/payments/verify').expect(204);
  account='second';
  await api.post('/api/payments/create-order').expect(204);
  await api.post('/api/student/virtual-labs/other/submit').expect(204);
});
