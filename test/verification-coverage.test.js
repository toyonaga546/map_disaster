import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {verificationSummary} from '../public/verification-summary.js';

const now=Date.parse('2026-12-08T04:00:00Z');
const base=()=>({created_at:new Date(now).toISOString(),
  metadata:{status:'読み取り済み',taken_at:new Date(now-60000).toISOString(),taken_at_timezone:'offset',location:'記録あり',warnings:[]},
  gps:{status:'consistent',distance:10,accuracy:10},
  provenance:{status:'verified'},ai:{status:'complete',result:'consistent'},
  streetview:{status:'available',images:[0,90,180,270].map(heading=>({heading}))},
  hazard:{status:'complete',category:'unknown',level:'unknown'},synthid_review:{result:'not_detected'}});

test('複数の失敗・警告を全て列挙し、場所の一致や最初の警告で他の結果を隠さない',()=>{
  const post={...base(),
    provenance:{status:'invalid',reason:'署名検証エラーの詳細'},
    ai:{status:'unavailable',reason:'画像比較APIが未設定'},
    gps:{status:'attention',distance:5000,accuracy:10},
    streetview:{status:'unavailable',reason:'周辺画像の利用上限に達しました'},
    hazard:{status:'unavailable',reason:'被災状況の解析タイムアウト'},
    synthid_review:{result:'detected',note:'公式ツールに表示された確認内容'},
    metadata:{...base().metadata,taken_at:new Date(now+60000).toISOString(),warnings:[
      '撮影日時が投稿日時より未来です。','写真の位置情報と投稿場所が1km以上離れています。',
      '写真の位置情報と投稿場所が1km以上離れています。','編集ソフトの情報があります。悪意ある改ざんを示すものではありません。',
      'その他の検証警告も残します。']},photo_votes:{genuine:3,false:1}};
  const result=verificationSummary(post,now),text=result.notes.join('\n');
  assert.equal(result.tone,'attention');
  for(const message of ['署名検証エラーの詳細','画像比較APIが未設定','周辺画像の利用上限','被災状況の解析タイムアウト',
    '投稿時の位置情報','時刻に問題あり','撮影場所が、投稿場所から1km以上','編集ソフトの情報','その他の検証警告',
    '公式ツールに表示された確認内容','25％','現地での判断が分かれています'])assert.ok(text.includes(message),message);
  for(const key of ['c2pa','image_comparison','gps','capture_time','streetview','hazard','metadata','exif_distance','synthid','votes'])
    assert.ok(result.checks.some(check=>check.key===key),key);
  assert.equal(result.notes.filter(note=>note.includes('撮影場所が、投稿場所から1km以上')).length,1);
  assert.equal(result.notes.filter(note=>note==='時刻に問題あり').length,1);
  const matched=verificationSummary({...base(),streetview:{status:'unavailable',reason:'ストリートビュー画像がありません'}},now);
  assert.ok(matched.notes.some(note=>note.includes('一致する可能性')));
  assert.ok(matched.notes.some(note=>note.includes('ストリートビュー画像がありません')));
  assert.equal(matched.title,'一部の確認ができませんでした');
});

test('各検証パネルの結果に対応する要約を網羅し、未確認を不一致としない',()=>{
  const cases=[
    ['c2pa','provenance',{status:'ai_generated'},'attention','AIで作られた記録'],
    ['c2pa','provenance',{status:'ai_edited'},'attention','加工'],
    ['c2pa','provenance',{status:'invalid'},'attention','整合性'],
    ['c2pa','provenance',{status:'untrusted',reason:'発行元の詳細'},'unknown','発行元の詳細'],
    ['c2pa','provenance',{status:'unavailable',reason:'検証失敗の詳細'},'unavailable','検証失敗の詳細'],
    ['c2pa','provenance',{status:'not_present'},'unknown','確認できませんでした'],
    ['c2pa','provenance',{status:'verified'},'complete','実写である保証ではありません'],
    ['image_comparison','ai',{status:'complete',result:'unknown',reason:'共通の建物が見えません'},'unknown','共通の建物が見えません'],
    ['image_comparison','ai',{status:'complete',result:'inconsistent',reason:'道路が異なります'},'attention','道路が異なります'],
    ['image_comparison','ai',{status:'unavailable',reason:'比較写真が不足'},'unavailable','比較写真が不足'],
    ['gps','gps',{status:'unknown',reason:'位置情報の許可なし'},'unknown','位置情報の許可なし'],
    ['streetview','streetview',{status:'unavailable',reason:'Googleキー未設定'},'unavailable','Googleキー未設定'],
    ['streetview','streetview',{status:'available',image_url:'/legacy.jpg'},'unknown','現在のAI比較処理ではこの形式を参照しません'],
    ['streetview','streetview',{status:'available',images:[]},'unavailable','比較用画像がありません'],
    ['streetview','streetview',undefined,'unknown','記録がありません'],
    ['hazard','hazard',{status:'complete',category:'fire',level:'high',reason:'炎が見えます'},'attention','炎が見えます'],
    ['hazard','hazard',{status:'complete',category:'road',level:'caution',reason:'道路障害が見えます'},'attention','道路障害が見えます'],
    ['hazard','hazard',{status:'complete',category:'unknown',level:'unknown',reason:'状況が読み取れません'},'unknown','状況が読み取れません'],
    ['hazard','hazard',{status:'unavailable',reason:'被災解析の失敗理由'},'unavailable','被災解析の失敗理由'],
    ['metadata','metadata',{status:'確認できない',reason:'メタデータなし'},'unknown','メタデータなし'],
    ['synthid','synthid_review',{result:'inconclusive',note:'公式の確認内容'},'unknown','公式の確認内容'],
    ['synthid','synthid_review',undefined,'unknown','手動確認の記録がありません']
  ];
  for(const [key,field,value,status,message] of cases){
    const result=verificationSummary({...base(),[field]:value},now);
    const check=result.checks.find(check=>check.key===key);
    assert.equal(check?.status,status,key+':'+JSON.stringify(value));
    assert.ok(check.message.includes(message),check.message);
    assert.ok(result.notes.includes(check.message));
  }
  const aiPhoto=verificationSummary({...base(),provenance:{status:'ai_generated'},
    hazard:{status:'complete',category:'fire',level:'high',reason:'参考の推定理由'}},now);
  const hazard=aiPhoto.checks.find(check=>check.key==='hazard');
  assert.equal(hazard.status,'unknown');
  assert.ok(hazard.message.includes('参考の推定理由'));
  assert.ok(!hazard.message.includes('危険度：高'));
});

test('解析中と待機時間超過を区別し、複数の進行状況も同時に残す',()=>{
  const post={...base(),ai:{status:'pending',started_at:new Date(now-1000).toISOString()},
    hazard:{status:'pending',started_at:new Date(now-1000).toISOString()}};
  const running=verificationSummary(post,now);
  for(const key of ['image_comparison','hazard'])assert.equal(running.checks.find(c=>c.key===key).status,'pending');
  const expired=verificationSummary(post,now+120000);
  for(const key of ['image_comparison','hazard'])assert.equal(expired.checks.find(c=>c.key===key).status,'unavailable');
  assert.ok(expired.notes.some(note=>note.includes('待機時間を超過')));
});

test('画面には全結果を描画し、外部AIや投稿者の理由をHTMLとして実行しない',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const escape=source.split('\n').find(line=>line.startsWith('const escape ='));
  const render=source.slice(source.indexOf('function verificationSummaryHTML('),source.indexOf('let voteLocation = null;'));
  const post={...base(),ai:{status:'unavailable',reason:'<script>alert("provider")</script>'},
    synthid_review:{result:'inconclusive',note:'<img src=x onerror=alert(1)>'}};
  const context={verificationSummary,post};vm.createContext(context);
  const html=vm.runInContext(escape+'\n'+render+'\nverificationSummaryHTML(post);',context);
  assert.equal((html.match(/<li>/g)||[]).length,verificationSummary(post).notes.length);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;img'));
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img src=x'));
});
