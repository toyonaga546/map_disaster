import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createSqliteStore} from '../src/post-store.js';
import {recentVotes} from '../public/vote-policy.js';

test('既存の日時不明票を保持し、再回答の日時と集計を原子的に更新する',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'vote-dates-'));
  const store=await createSqliteStore(dir);
  const now=Date.parse('2026-12-08T12:00:00Z');
  try{
    await store.create({id:'one'},{token_hash:'hash',gps_samples:[]});
    await store.vote('one','legacy','false');
    await store.vote('one','old','false',true,new Date(now-25*3600000).toISOString());
    await store.vote('one','new','genuine',true,new Date(now-1000).toISOString());
    let totals=(await store.get('one')).post.photo_votes;
    assert.equal(recentVotes(totals,now).total,1);
    assert.equal(recentVotes(totals,now).undated,1);
    await Promise.all([
      store.vote('one','old','genuine',true,new Date(now).toISOString()),
      store.vote('one','new','false',true,new Date(now).toISOString())
    ]);
    totals=(await store.get('one')).post.photo_votes;
    assert.equal(totals.genuine,1);
    assert.equal(totals.false,2);
    assert.equal(recentVotes(totals,now).total,2);
    assert.equal(recentVotes(totals,now).historical,0);
    assert.ok(!JSON.stringify(totals).includes('legacy'));
    assert.equal(totals.activity.length,1);
  }finally{await store.close();await rm(dir,{recursive:true,force:true});}
});
test('同時リクエストでも上限を超えず、期限後は受付を再開する',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'vote-rates-'));
  const store=await createSqliteStore(dir);
  try{
    const results=await Promise.all(Array.from({length:8},()=>store.consumeRateLimit('subject',5,60000,100000)));
    assert.equal(results.filter(result=>result.allowed).length,5);
    assert.equal(results.find(result=>!result.allowed).retry_after,60);
    assert.equal((await store.consumeRateLimit('another',5,60000,100000)).allowed,true);
    assert.equal((await store.consumeRateLimit('subject',5,60000,160000)).allowed,true);
  }finally{await store.close();await rm(dir,{recursive:true,force:true});}
});


test('同じ投稿のAI解析が同時に開始されても実行権を一つに絞る',async()=>{
  const {createApp}=await import('../src/server.js');
  const dir=await mkdtemp(path.join(os.tmpdir(),'analysis-lease-'));
  const app=await createApp(dir);
  try{
    await app.store.create({id:'pending',created_at:new Date().toISOString(),ai:{status:'pending'}},
      {token_hash:'hash',gps_samples:[],ai_consent:false});
    const results=await Promise.all([app.runAnalysis('pending'),app.runAnalysis('pending')]);
    assert.equal(results.filter(result=>result!==null).length,1);
    assert.equal((await app.store.get('pending')).post.ai.status,'unavailable');
    assert.equal((await app.store.get('pending')).post.analysis_lease,null);
  }finally{await app.images.close();await app.store.close();await rm(dir,{recursive:true,force:true});}
});

