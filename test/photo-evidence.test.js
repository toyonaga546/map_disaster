import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {captureMetadata} from '../src/photo-metadata.js';
import {assessPhotoLocation,comparePhotoFreshness,photoTime,photoTimeLabel} from '../public/photo-evidence.js';
import {verificationSummary} from '../public/verification-summary.js';
import {postLifecycle} from '../public/lifecycle.js';
import {groupIncidents,groupMapTarget,selectIncidentGroups,incidentTimeline} from '../public/incidents.js';
import {priority} from '../src/domain.js';
import {createApp} from '../src/server.js';

const now=Date.parse('2026-12-01T03:00:00Z');
function post(id,minutes=6,distance=4310) {
  return {id,latitude:35,longitude:139,description:id,created_at:new Date(now).toISOString(),
    metadata:{taken_at:new Date(now-minutes*60000).toISOString(),taken_at_timezone:'offset',warnings:[]},
    gps:{status:'attention',distance,accuracy:10},ai:{status:'complete',result:'consistent'},
    hazard:{status:'complete',category:'flood',level:'caution'}};
}
test('EXIFのUTCオフセットで正規化し、タイムゾーンなし・不正な日付を推測しない',()=>{
  const capture=captureMetadata({DateTimeOriginal:'2026:12:01 12:00:00',OffsetTimeOriginal:'+09:00'});
  assert.equal(capture.taken_at,'2026-12-01T03:00:00.000Z');
  assert.equal(capture.taken_at_timezone,'offset');
  assert.equal(captureMetadata({DateTimeOriginal:'2026:12:01 01:00:00',OffsetTimeOriginal:'+09:00'}).taken_at,'2026-11-30T16:00:00.000Z');
  const missing=captureMetadata({DateTimeOriginal:'2026:12:01 12:00:00'});
  assert.equal(missing.taken_at,null);assert.equal(missing.taken_at_timezone,'unknown');
  for(const date of ['2026:02:30 12:00:00','2026:12:01 24:00:00','not a date'])
    assert.equal(captureMetadata({DateTimeOriginal:date,OffsetTimeOriginal:'+09:00'}).taken_at,null);
  assert.equal(captureMetadata({DateTimeOriginal:'2026:12:01 12:00:00',OffsetTimeOriginal:'+14:30'}).taken_at,null);
  assert.equal(captureMetadata({}).taken_at_timezone,'missing');
});
test('時速40kmの境界と経過時間による緩和を評価し、現在地の最新測位を使う',()=>{
  const p=post('one');
  assert.equal(assessPhotoLocation(p).allowance_meters,4310);
  assert.equal(assessPhotoLocation(p).status,'consistent');
  assert.equal(assessPhotoLocation({...p,gps:{...p.gps,distance:4311}}).status,'attention');
  assert.equal(assessPhotoLocation(post('hour',60)).allowance_meters,40310);
  assert.equal(assessPhotoLocation(post('now',0,311)).status,'attention');
  assert.equal(assessPhotoLocation({...p,gps:{...p.gps,current_distance:5000,current_accuracy:10}}).status,'attention');
  assert.equal(assessPhotoLocation({...p,gps:{...p.gps,motion_anomaly:true}}).status,'attention');
});
test('撮影日時不明・未来・GPS不明は時間で緩和しない',()=>{
  const p=post('one',60,5000);
  for(const metadata of [{},{taken_at:new Date(now+60000).toISOString(),taken_at_timezone:'offset'}]) {
    const result=assessPhotoLocation({...p,metadata});
    assert.equal(result.allowance_meters,310);assert.equal(result.status,'attention');
    assert.equal(assessPhotoLocation({...p,metadata,gps:{status:'consistent',distance:10,accuracy:10}}).status,'unknown');
  }
  assert.equal(assessPhotoLocation({...p,gps:{status:'unknown'}}).status,'unknown');
  assert.equal(assessPhotoLocation({...p,gps:{status:'consistent',distance:0,accuracy:1001}}).status,'unknown');
  assert.equal(photoTime({...p,metadata:{taken_at:'broken'}}).status,'unknown');
  const future=verificationSummary({...post('future',-1,10),gps:{status:'consistent',distance:10,accuracy:10}});
  assert.equal(future.tone,'attention');
  assert.ok(future.notes.includes('時刻に問題あり'));
});
test('読める撮影日時は時差なしでも日本時間で評価し、GPSなしを時刻不明にしない',()=>{
  const p={...post('no-offset',60,5000),metadata:{taken_at_local:'2026-12-01 11:00:00',taken_at_timezone:'unknown'}};
  const time=photoTime(p);
  assert.equal(time.status,'known');
  assert.equal(time.taken_at,'2026-12-01T02:00:00.000Z');
  assert.equal(time.timezone_assumed,true);
  assert.equal(time.timezone_verified,false);
  assert.match(photoTimeLabel(p),/11:00:00.*日本時間として評価/);
  assert.equal(assessPhotoLocation(p).allowance_meters,40310);
  assert.equal(assessPhotoLocation(p).status,'consistent');
  assert.match(assessPhotoLocation(p).reason,/日本時間/);
  assert.ok(verificationSummary(p).notes.includes('時刻に問題なし'));
  assert.ok(verificationSummary({...p,gps:{status:'unknown'}}).notes.includes('時刻に問題なし'));
  const legacy=post('legacy',60,5000);delete legacy.metadata.taken_at_timezone;
  assert.equal(assessPhotoLocation(legacy).status,'consistent');
  assert.ok(verificationSummary(legacy).notes.includes('時刻に問題なし'));
  const future={...p,metadata:{taken_at_local:'2026-12-01 12:01:00',taken_at_timezone:'unknown'}};
  assert.ok(verificationSummary(future).notes.includes('時刻に問題あり'));
  for(const taken_at_local of ['2026-02-30 11:00:00','broken'])
    assert.ok(verificationSummary({...p,metadata:{taken_at_local}}).notes.includes('時刻は不明'));
});
test('総評は時刻を三択の一言にし、計算理由や撮影日時を重複表示しない',()=>{
  const p={...post('one',1,5000),provenance:{status:'ai_generated'}};
  const result=verificationSummary(p);
  assert.ok(result.notes.includes('投稿時の位置情報と、指定された場所の整合性に注意が必要です。'));
  assert.ok(result.notes.includes('時刻に問題あり'));
  assert.ok(!result.notes.some(note=>/時速40km|許容距離|^撮影 /.test(note)));
  assert.ok(!result.notes.some(note=>note.includes('大きな矛盾は見つかりません')));
  const older=verificationSummary(post('older',60,5000));
  assert.ok(!older.notes.some(note=>note==='投稿時の位置情報と、指定された場所の整合性に注意が必要です。'));
  assert.ok(older.notes.includes('時刻に問題なし'));
  const unknown=verificationSummary({...p,metadata:{}});
  assert.ok(unknown.notes.includes('時刻は不明'));
  for(const summary of [result,older,unknown])
    assert.equal(summary.notes.filter(note=>['時刻に問題あり','時刻に問題なし','時刻は不明'].includes(note)).length,1);
});
test('古い写真の新規投稿を上位に戻さず、一覧・代表ピン・時系列・優先履歴の順序を統一する',()=>{
  const fresh={...post('fresh',5,10),created_at:new Date(now-60000).toISOString()};
  const old=post('old',120,10), unknown={...post('unknown'),metadata:{}},future=post('future',-1);
  const all=[old,unknown,future,fresh];
  assert.deepEqual([...all].sort(comparePhotoFreshness).map(p=>p.id),['fresh','old','unknown','future']);
  assert.deepEqual(priority(all).map(p=>p.id),['fresh','old','unknown']);
  const group=groupIncidents([old,fresh],now)[0];
  assert.equal(groupMapTarget(group).representative.id,'fresh');
  assert.deepEqual(incidentTimeline(group).map(event=>event.post.id),['fresh','old']);
  const other={...post('other',30,10),longitude:140};
  assert.equal(selectIncidentGroups([other,old,fresh],{now})[0].posts.some(p=>p.id==='fresh'),true);
});
test('古い撮影日時を表示期限の起点とし、再アップロードで現況に復帰させない',()=>{
  const old=post('old',48*60);
  assert.equal(postLifecycle(old,now).status,'expired');
  assert.equal(selectIncidentGroups([old],{now}).length,0);
  assert.equal(selectIncidentGroups([old],{now,archive:true}).length,1);
  assert.equal(postLifecycle({...old,metadata:{}},now).status,'active');
});
test('実際のEXIF付き画像から投稿し、APIの評価・一覧・詳細履歴を撮影日時順にする',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'disaster-photo-time-'));
  const app=await createApp(dir,undefined,undefined,async()=>null,{deferAnalysis:true});
  await new Promise((resolve,reject)=>{app.server.once('error',reject);app.server.listen(0,'127.0.0.1',resolve);});
  const base='http://127.0.0.1:'+app.server.address().port;
  async function submit(minutes,withOffset=true) {
    const date=new Date(Date.now()-minutes*60000+(withOffset?0:9*3600000)).toISOString().slice(0,19).replace(/-/g,':').replace('T',' ');
    const bytes=await sharp({create:{width:8,height:8,channels:3,background:'#456'}}).jpeg()
      .withExif({IFD2:{DateTimeOriginal:date,...(withOffset?{OffsetTimeOriginal:'+00:00'}:{})}}).toBuffer();
    const response=await fetch(base+'/api/posts',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({latitude:35,longitude:139,description:'time fixture',
        samples:[{latitude:35.09,longitude:139,accuracy:10,recorded_at:Date.now()}],
        image:'data:image/jpeg;base64,'+bytes.toString('base64')})});
    assert.equal(response.status,201);return (await response.json()).post;
  }
  try{
    const fresh=await submit(2),old=await submit(30),unknown=await submit(40,false);
    assert.equal(fresh.photo_location.status,'attention');
    assert.equal(old.photo_location.status,'consistent');
    assert.equal(unknown.metadata.taken_at_timezone,'unknown');
    assert.equal(unknown.photo_location.status,'consistent');
    assert.ok(verificationSummary(unknown).notes.includes('時刻に問題なし'));
    const listed=await (await fetch(base+'/api/posts')).json();
    assert.deepEqual(listed.map(p=>p.id),[fresh.id,old.id,unknown.id]);
    assert.ok(!JSON.stringify(listed).includes('gps_samples'));
    const detail=await (await fetch(base+'/api/posts/'+old.id)).json();
    assert.deepEqual(detail.history.map(p=>p.id),[fresh.id,old.id,unknown.id]);
    assert.equal(detail.post.photo_location.status,'consistent');
    assert.equal((await fetch(base+'/photo-evidence.js')).status,200);
  }finally{await new Promise(resolve=>app.server.close(resolve));await app.store.close();await rm(dir,{recursive:true,force:true});}
});
