import {test} from 'node:test';
import assert from 'node:assert/strict';
import {recentVotes,hasSituationDisagreement} from '../public/vote-policy.js';
import {verificationSummary} from '../public/verification-summary.js';

const now=Date.parse('2026-12-08T12:00:00Z');
const votes=(genuine,fake,at=new Date(now-1000).toISOString())=>({
  genuine,false:fake,activity:[{at,genuine,false:fake,verified_genuine:genuine,verified_false:fake}]
});
test('1〜4票は参考、5票以上かつ25％以上の相違報告で注意表示する',()=>{
  assert.equal(hasSituationDisagreement(votes(0,1),now),false);
  assert.equal(hasSituationDisagreement(votes(0,4),now),false);
  assert.equal(hasSituationDisagreement(votes(0,5),now),true);
  assert.equal(hasSituationDisagreement(votes(4,1),now),false);
  assert.equal(hasSituationDisagreement(votes(6,2),now),true);
  assert.equal(hasSituationDisagreement(votes(7,2),now),false);
  assert.equal(hasSituationDisagreement({genuine:0,false:50},now),false);
});
test('24時間ちょうどを過去回答に移し、日時不明の票を現在の割合に含めない',()=>{
  const data={genuine:10,false:8,activity:[
    {at:new Date(now-3600000).toISOString(),genuine:2,false:3,verified_genuine:2,verified_false:3},
    {at:new Date(now-24*3600000).toISOString(),genuine:4,false:1}
  ]};
  const recent=recentVotes(data,now);
  assert.equal(recent.total,5);
  assert.equal(recent.historical,5);
  assert.equal(recent.undated,8);
  assert.equal(recent.latest_at,new Date(now-3600000).toISOString());
  assert.equal(recentVotes(data,now+24*3600000).total,0);
});
test('現在の状況の回答として表示し、少数票や古い回答を偽画像の根拠にしない',()=>{
  const current=Date.now();
  const data=votes(0,5,new Date(current-1000).toISOString());
  const result=verificationSummary({photo_votes:data});
  assert.equal(result.title,'現在は写真と状況が変わっている可能性があります');
  assert.ok(result.notes.some(note=>note.includes('撮影時点で本物')));
  const small=verificationSummary({photo_votes:votes(0,1,new Date(current-1000).toISOString())});
  assert.equal(small.tone,'neutral');
  assert.ok(small.notes.some(note=>note.includes('参考情報')));
  assert.equal(verificationSummary({photo_votes:votes(0,10,new Date(current-25*3600000).toISOString())}).tone,'neutral');
});

