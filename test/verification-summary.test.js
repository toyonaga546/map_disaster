import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {verificationSummary, aiInvolvementSuspected, verificationDetailPolarities} from '../public/verification-summary.js';

test('生成記録や不一致を場所の一致より優先し、複数の理由を表示する', () => {
  const result=verificationSummary({
    provenance:{status:'ai_generated'},gps:{status:'consistent'},
    ai:{status:'complete',result:'consistent'},photo_votes:{genuine:2,false:6,activity:[{at:new Date().toISOString(),genuine:2,false:6}]}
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
  assert.equal(verificationSummary({photo_votes:{genuine:3,false:1}}).tone,'neutral');
  assert.equal(verificationSummary({photo_votes:{genuine:1,false:3}}).tone,'neutral');
  assert.equal(verificationSummary({photo_votes:{genuine:0,false:1}}).tone,'neutral');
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
test('EXIFの位置の乖離と未来の撮影日時を総評の警告にし、編集ソフトの情報だけでは警告しない', () => {
  const far=verificationSummary({metadata:{warnings:['写真の位置情報と投稿場所が1km以上離れています。']}});
  assert.equal(far.title,'確認が必要な点が見つかりました');
  assert.match(far.notes[0],/撮影場所.*1km以上/);
  const future=verificationSummary({metadata:{warnings:['撮影日時が投稿日時より未来です。EXIFのタイムゾーンは不明な場合があります。']}});
  assert.equal(future.tone,'attention');
  assert.equal(future.notes[0],'時刻に問題あり');
  const both=verificationSummary({metadata:{warnings:['撮影日時が投稿日時より未来です。','写真の位置情報と投稿場所が1km以上離れています。']},
    ai:{status:'complete',result:'consistent'}});
  assert.equal(both.tone,'attention');
  assert.equal(both.notes.filter(note=>/撮影場所|時刻に問題あり/.test(note)).length,2);
  const software=verificationSummary({metadata:{warnings:['編集ソフトの情報があります。悪意ある改ざんを示すものではありません。']}});
  assert.equal(software.tone,'neutral');
  assert.equal(verificationSummary({metadata:{status:'確認できない'}}).tone,'neutral');
});
test('投稿詳細を画像・説明・投票・まとめの順に表示し、比較情報を折りたたむ', async () => {
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const start=source.indexOf('async function showDetail(id)');
  const end=source.indexOf("$('detail-content').onclick",start);
  const post={id:'one',image_url:'/images/one.jpg',created_at:'2026-12-01T00:00:00Z',
    latitude:35,longitude:139,description:'説明本文',gps:{label:'GPS',reason:'GPS理由'},
    ai:{reason:'比較理由'},metadata:{status:'確認できない',warnings:[]}};
  const content={innerHTML:''}, dialog={open:false,show(){this.open=true;},addEventListener(){}};
  const context={activeDetail:null,activeDetailPost:null,stopVoteLocation(){},$:id=>id==='detail-content'?content:dialog,
    api:async()=>({post,history:[],priority:[]}),date:s=>s,escape:s=>String(s??''),
    lifecycleHTML:()=>'', photoVoteSection:()=>'<section>投票欄</section>',
    verificationSummaryHTML:()=>'<section>確認結果まとめ</section>',
    verificationDetailGroupsHTML:()=>'<section>比較写真</section>',photoTimeLabel:()=>'',
    aiLabel:()=>'',map:{setView(){}},toast:message=>assert.fail(message)};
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
test('AI生成・AI編集の記録とSynthID検出の報告だけをAI関与の疑いとする', () => {
  assert.equal(aiInvolvementSuspected({provenance:{status:'ai_generated'}}),true);
  assert.equal(aiInvolvementSuspected({provenance:{status:'ai_edited'}}),true);
  assert.equal(aiInvolvementSuspected({synthid_review:{result:'detected'}}),true);
  for(const status of ['verified','not_present','untrusted','invalid','unavailable',undefined]) {
    assert.equal(aiInvolvementSuspected({provenance:{status}}),false);
  }
  assert.equal(aiInvolvementSuspected({synthid_review:{result:'not_detected'}}),false);
  assert.equal(aiInvolvementSuspected({synthid_review:{result:'inconclusive'}}),false);
});
test('AI関与が疑われる投稿は、AI推定の危険度にかかわらず判断困難として表示する', async () => {
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const start=source.indexOf('const hazardTypes');
  const end=source.indexOf('function photoVoteSummary',start);
  const context={aiInvolvementSuspected};
  vm.createContext(context);
  const hazardDisplay=vm.runInContext(source.slice(start,end)+';hazardDisplay',context);
  const hazard={status:'complete',category:'flood',level:'high',reason:'浸水が見られる'};
  const normal=hazardDisplay({hazard});
  assert.equal(normal.level,'high');
  assert.equal(normal.label,'浸水 · 危険度：高');
  for(const post of [{provenance:{status:'ai_generated'}},{provenance:{status:'ai_edited'}},{synthid_review:{result:'detected'}}]) {
    const result=hazardDisplay({...post,hazard});
    assert.equal(result.level,'unknown');
    assert.equal(result.symbol,'水');
    assert.match(result.label,/浸水 · 判断困難（AI関与の疑い）/);
    assert.match(result.reason,/AIによる生成・加工の疑い.*浸水が見られる/);
  }
  assert.equal(hazardDisplay({provenance:{status:'invalid'},hazard}).level,'high');
});

test('確認結果はシステム・投稿者・現地からの回答の出所を保持する',()=>{
 const result=verificationSummary({provenance:{status:'ai_generated'},synthid_review:{result:'detected'}});
 assert.ok(result.findings.some(item=>item.source==='system'&&item.text.includes('記録')));
 assert.ok(result.findings.some(item=>item.source==='author'&&item.text.includes('電子透かし')));
 assert.ok(result.findings.some(item=>item.source==='community'&&item.text.includes('回答')));
 assert.deepEqual(result.findings.map(item=>item.text),result.notes);
});

test('総合目安とプラス・マイナス・未確認の3区分を出し分ける', async () => {
  const nowIso = new Date().toISOString();
  // 強い警告があれば要注意となり、プラスと未確認もそれぞれの区分へ分かれる
  const danger = verificationSummary({
    provenance: { status: 'ai_generated' },
    ai: { status: 'complete', result: 'consistent' },
    photo_votes: { genuine: 5, false: 0, activity: [{ at: nowIso, genuine: 5, false: 0 }] }
  });
  assert.equal(danger.verdict.level, 'danger');
  assert.equal(danger.verdict.label, '要注意');
  assert.ok(danger.groups.negative.some(item => item.text.includes('AIで作られた記録')));
  assert.ok(danger.groups.positive.some(item => item.text.includes('一致する可能性')));
  assert.ok(danger.groups.positive.some(item => item.text.includes('0％が「現在の状況と異なる」')));

  // GPSの軽微なズレのみなら一部注意になる
  const caution = verificationSummary({ gps: { status: 'attention' } });
  assert.equal(caution.verdict.level, 'caution');
  assert.equal(caution.verdict.label, '一部注意');

  // マイナスが無く周辺画像一致や来歴確認済みがあれば手がかりありになる
  const good = verificationSummary({
    provenance: { status: 'verified' },
    gps: { status: 'consistent', distance: 10, accuracy: 10 },
    ai: { status: 'complete', result: 'consistent' }
  });
  assert.equal(good.verdict.level, 'good');
  assert.equal(good.verdict.label, '手がかりあり');
  assert.ok(good.groups.positive.some(item => item.text.includes('AI生成・編集の記録はありません')));

  // 材料が乏しい場合は判断材料不足になる
  const insufficient = verificationSummary({});
  assert.equal(insufficient.verdict.level, 'neutral');
  assert.equal(insufficient.verdict.label, '判断材料不足');
  assert.ok(insufficient.groups.neutral.length >= 2);

  // 詳細パネルのHTMLに総合目安と3区分のブロックが含まれる
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('function summaryItemsHTML(');
  const end = source.indexOf('let voteLocation = null;', start);
  const ctx = { verificationSummary, escape: s => String(s ?? '') };
  vm.createContext(ctx);
  vm.runInContext(source.slice(start, end), ctx);
  const html = ctx.verificationSummaryHTML({
    provenance: { status: 'ai_generated' },
    ai: { status: 'complete', result: 'consistent' }
  });
  assert.match(html, /verdict-danger/);
  assert.match(html, /注意が必要な点/);
  assert.match(html, /信頼性を支える手がかり/);
  assert.match(html, /まだ確認できていない点・補足/);
});

test('詳しい確認結果の各項目を、確認できた・不明・デマの可能性が高いに振り分ける', () => {
  const good=verificationDetailPolarities({provenance:{status:'verified'},ai:{status:'complete',result:'consistent'},metadata:{warnings:[]}});
  assert.equal(good.provenance,'positive');
  assert.equal(good.ai,'positive');
  assert.equal(good.hazard,'neutral');
  assert.equal(good.streetview,'neutral');
  assert.equal(good.metadata,'neutral');
  const bad=verificationDetailPolarities({provenance:{status:'ai_generated'},ai:{status:'complete',result:'inconsistent'},
    synthid_review:{result:'detected'},gps:{status:'attention'},metadata:{warnings:['写真の位置情報と投稿場所が1km以上離れています。']}});
  for(const key of ['provenance','ai','synthid','location','metadata']) assert.equal(bad[key],'negative',key);
  const unknown=verificationDetailPolarities({provenance:{status:'not_present'},ai:{status:'pending'},synthid_review:{result:'not_detected'}});
  for(const key of ['provenance','ai','synthid','location','metadata']) assert.equal(unknown[key],'neutral',key);
  assert.equal(verificationDetailPolarities({provenance:{status:'invalid'}}).provenance,'negative');
  assert.equal(verificationDetailPolarities({ai:{status:'complete',result:'unknown'}}).ai,'neutral');
});
