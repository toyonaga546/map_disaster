import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {verificationSummary} from '../public/verification-summary.js';

test('生成記録や不一致を場所の一致より優先し、複数の理由を表示する', () => {
  const result=verificationSummary({
    provenance:{status:'ai_generated'},gps:{status:'consistent'},
    ai:{status:'complete',result:'consistent'},photo_votes:{genuine:2,false:6}
  });
  assert.equal(result.tone,'attention');
  assert.match(result.notes[0],/AIで作られた記録/);
  assert.ok(result.notes.some(note=>note.includes('75％')));
  assert.ok(result.notes.some(note=>note.includes('一致する可能性')));
  const mismatch=verificationSummary({gps:{status:'attention'},ai:{status:'complete',result:'inconsistent'}});
  assert.equal(mismatch.tone,'attention');
  assert.ok(mismatch.notes.some(note=>note.includes('一致しない')));
});
test('25％の境界、投票なし、未確認、処理中と失敗を区別する', () => {
  assert.equal(verificationSummary({photo_votes:{genuine:3,false:1}}).title,'現地での判断が分かれています');
  assert.equal(verificationSummary({photo_votes:{genuine:1,false:3}}).title,'現地での判断が分かれています');
  assert.equal(verificationSummary({photo_votes:{genuine:0,false:1}}).title,'現地から「状況と異なる」との声があります');
  assert.equal(verificationSummary({photo_votes:{genuine:4,false:1}}).tone,'neutral');
  assert.equal(verificationSummary({}).title,'判断材料がまだ十分ではありません');
  assert.equal(verificationSummary({ai:{status:'pending'}}).title,'画像と投稿場所を確認しています');
  assert.equal(verificationSummary({provenance:{status:'unavailable'}}).title,'一部の確認ができませんでした');
  assert.equal(verificationSummary({ai:{status:'complete',result:'consistent'}}).tone,'evidence');
  assert.equal(verificationSummary({ai:{status:'complete',result:'consistent'}}).title,'周辺画像と場所が一致する手がかりがあります');
});
test('AI編集と手動申告を区別し、識別情報なしを実写と判定しない', () => {
  assert.match(verificationSummary({provenance:{status:'ai_edited'}}).notes[0],/加工/);
  const manual=verificationSummary({synthid_review:{result:'detected'}});
  assert.match(manual.notes[0],/投稿者.*報告/);
  for(const status of ['not_present','untrusted',undefined]) {
    const result=verificationSummary({provenance:{status}});
    assert.equal(result.tone,'neutral');
    assert.ok(result.notes.some(note=>note.includes('確認できませんでした')));
  }
});
test('投稿詳細を画像・説明・投票・まとめの順に表示し、比較情報を折りたたむ', async () => {
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const start=source.indexOf('async function showDetail(id)');
  const end=source.indexOf("$('detail-content').onclick",start);
  const post={id:'one',image_url:'/images/one.jpg',created_at:'2026-12-01T00:00:00Z',
    latitude:35,longitude:139,description:'説明本文',gps:{label:'GPS',reason:'GPS理由'},
    ai:{reason:'比較理由'},metadata:{status:'確認できない',warnings:[]}};
  const content={innerHTML:''}, dialog={open:false,showModal(){this.open=true;},addEventListener(){}};
  const context={stopVoteLocation(){},$:id=>id==='detail-content'?content:dialog,
    api:async()=>({post,history:[],priority:[]}),date:s=>s,escape:s=>String(s??''),
    photoVoteSection:()=>'<section>投票欄</section>',
    verificationSummaryHTML:()=>'<section>確認結果まとめ</section>',
    hazardDetails:()=>'',provenanceHTML:()=>'',synthidReviewHTML:()=>'',streetviewHTML:()=>'<section>比較写真</section>',
    aiLabel:()=>'',toast:message=>assert.fail(message)};
  vm.createContext(context);
  await vm.runInContext(source.slice(start,end)+'showDetail("one");',context);
  const html=content.innerHTML;
  assert.ok(html.indexOf('detail-photo')<html.indexOf('説明本文'));
  assert.ok(html.indexOf('説明本文')<html.indexOf('投票欄'));
  assert.ok(html.indexOf('投票欄')<html.indexOf('確認結果まとめ'));
  assert.ok(html.indexOf('詳しい確認結果を見る')<html.indexOf('比較写真'));
  assert.match(html,/<details class="verification-details"><summary>/);
  assert.equal(dialog.open,true);
});
