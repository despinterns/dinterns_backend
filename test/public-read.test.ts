import {test} from 'node:test';
import assert from 'node:assert/strict';
import {publicRead} from '../src/public-read.js';

test('public reads share concurrent work, expire and clear on edit',async()=>{
  let calls=0;
  const cache=publicRead(async()=>++calls,20000);
  assert.deepEqual(await Promise.all(Array.from({length:50},()=>cache.read())),Array(50).fill(1));
  assert.equal(await cache.read(),1);
  cache.clear();
  assert.equal(await cache.read(),2);
  const expired=publicRead(async()=>++calls,0);
  assert.equal(await expired.read(),3);
  assert.equal(await expired.read(),4);
});
test('a rejected read is retried and a stale read cannot overwrite an edit',async()=>{
  let calls=0;
  const cache=publicRead(async()=>{if(++calls===1)throw Error('offline');return calls;},3000);
  await assert.rejects(cache.read(),/offline/);
  assert.equal(await cache.read(),2);
  let finish!:(n:number)=>void;
  const pending=new Promise<number>(resolve=>{finish=resolve;});
  const edits=publicRead(async()=>++calls===3?pending:4,20000);
  const old=edits.read();
  edits.clear();
  assert.equal(await edits.read(),4);
  finish(3);
  assert.equal(await old,3);
  assert.equal(await edits.read(),4);
  assert.equal(calls,4);
});
