import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import sharp from 'sharp';
import { createApp, parseAllowedOrigins } from '../src/server.js';
import { lifecycleLabel } from '../public/lifecycle.js';
import { gpsResult, distance, priority } from '../src/domain.js';
import { compareImages } from '../src/ai.js';

test('距離計算とGPSの精度・未取得・矛盾の評価',()=>{
  assert.equal(distance({latitude:0,longitude:0},{latitude:0,longitude:0}),0);
  assert.ok(Math.abs(distance({latitude:0,longitude:0},{latitude:0,longitude:1})-111195)<5);
  const point={latitude:35,longitude:139};
  assert.equal(gpsResult(point,[]).status,'unknown');
  assert.equal(gpsResult(point,[{...point,accuracy:1500}]).status,'unknown');
  assert.equal(gpsResult(point,[{...point,accuracy:10}]).status,'consistent');
  assert.equal(gpsResult(point,[{latitude:36,longitude:139,accuracy:10}]).status,'attention');
});
test('時系列GPSデータによる重み付き評価・スパイク除外・ワープ検知・移動到着を検証',()=>{
  const point={latitude:35.68,longitude:139.76};
  const baseTime=Date.now()-25000;
  // 測位精度が徐々に収束し投稿地点付近に留まるケース
  const converging=[
    {latitude:35.684,longitude:139.764,accuracy:500,recorded_at:baseTime},
    {latitude:35.682,longitude:139.762,accuracy:200,recorded_at:baseTime+5000},
    {latitude:35.6805,longitude:139.7605,accuracy:40,recorded_at:baseTime+10000},
    {latitude:35.6801,longitude:139.7601,accuracy:15,recorded_at:baseTime+15000},
    {latitude:35.68,longitude:139.76,accuracy:10,recorded_at:baseTime+20000}
  ];
  assert.equal(gpsResult(point,converging).status,'consistent');

  // 1点だけ高精度な遠方スパイクが混入しても他が投稿地点付近なら救済するケース
  const withSpike=[
    {latitude:35.68,longitude:139.76,accuracy:30,recorded_at:baseTime},
    {latitude:35.6801,longitude:139.7601,accuracy:25,recorded_at:baseTime+5000},
    {latitude:35.78,longitude:139.86,accuracy:5,recorded_at:baseTime+10000},
    {latitude:35.6802,longitude:139.7602,accuracy:25,recorded_at:baseTime+15000},
    {latitude:35.68,longitude:139.76,accuracy:20,recorded_at:baseTime+20000}
  ];
  assert.equal(gpsResult(point,withSpike).status,'consistent');

  // 先頭1点だけ投稿地点付近で残りが遠方に停滞しているケースは注意判定にする
  const mostlyFar=[
    {latitude:35.68,longitude:139.76,accuracy:10,recorded_at:baseTime},
    {latitude:35.71,longitude:139.79,accuracy:15,recorded_at:baseTime+5000},
    {latitude:35.7101,longitude:139.7901,accuracy:15,recorded_at:baseTime+10000},
    {latitude:35.7102,longitude:139.7902,accuracy:15,recorded_at:baseTime+15000}
  ];
  assert.equal(gpsResult(point,mostlyFar).status,'attention');

  // 短時間に複数回の不自然なワープを繰り返すケースは注意判定にする
  const repeatedJumps=[
    {latitude:35.68,longitude:139.76,accuracy:10,recorded_at:baseTime},
    {latitude:35.78,longitude:139.86,accuracy:10,recorded_at:baseTime+3000},
    {latitude:35.88,longitude:139.96,accuracy:10,recorded_at:baseTime+6000},
    {latitude:35.68,longitude:139.76,accuracy:10,recorded_at:baseTime+9000}
  ];
  assert.equal(gpsResult(point,repeatedJumps).status,'attention');

  // 自然な移動速度で投稿地点へ近づき最新測位が範囲内に到着したケースは整合とする
  const movingArrival=[
    {latitude:35.6855,longitude:139.76,accuracy:15,recorded_at:baseTime},
    {latitude:35.6837,longitude:139.76,accuracy:15,recorded_at:baseTime+10000},
    {latitude:35.6819,longitude:139.76,accuracy:15,recorded_at:baseTime+20000},
    {latitude:35.6801,longitude:139.76,accuracy:15,recorded_at:baseTime+30000}
  ];
  assert.equal(gpsResult(point,movingArrival).status,'consistent');
});
test('最新3件と整合性上位3件を重複なく選ぶ',()=>{
  const posts=Array.from({length:8},(_,i)=>({id:String(i),created_at:`2026-10-${String(20-i).padStart(2,'0')}T12:00:00Z`,
    metadata:{taken_at:`2026-10-${String(20-i).padStart(2,'0')}T12:00:00Z`,taken_at_timezone:'offset'},
    gps:{status:i>4?'consistent':'unknown',distance:10,accuracy:10},ai:{result:'unknown'}}));
  const result=priority(posts);
  assert.deepEqual(result.map(p=>p.id),['0','1','2','5','6','7']);
  assert.equal(new Set(priority(posts.slice(4)).map(p=>p.id)).size,4);
});
let app,dir,base;
before(async()=>{dir=await mkdtemp(path.join(os.tmpdir(),'disaster-test-'));app=await createApp(dir);await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));base=`http://127.0.0.1:${app.server.address().port}`;});
after(async()=>{await new Promise(resolve=>app.server.close(resolve));app.db.close();await rm(dir,{recursive:true,force:true});});
async function request(route,method='GET',value,token){const response=await fetch(base+route,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},...(value?{body:JSON.stringify(value)}:{})});return {status:response.status,body:await response.json()};}
async function fixture(){const image=await sharp({create:{width:20,height:20,channels:3,background:'#345a43'}}).jpeg().withExif({IFD0:{Make:'TestCamera',Software:'Photo Editor'}}).toBuffer();return {latitude:35.68,longitude:139.76,description:'現地で確認した状況です。',samples:[{latitude:35.68,longitude:139.76,accuracy:10,recorded_at:Date.now()}],image:`data:image/jpeg;base64,${image.toString('base64')}`,ai_consent:false};}
test('投稿→永続保存→非公開情報の除外→専用リンク編集削除',async()=>{
  const created=await request('/api/posts','POST',await fixture());assert.equal(created.status,201);
  const {post,management_token:token}=created.body;
  assert.equal(post.provenance.status,'not_present');
  assert.equal(token.length,43);assert.equal(post.gps.status,'consistent');
  assert.equal(post.metadata.software,'Photo Editor');assert.equal(post.metadata.warnings.length,1);
  const row=app.db.prepare('SELECT * FROM posts WHERE id=?').get(post.id);
  assert.notEqual(row.token_hash,token);assert.equal(JSON.parse(row.gps_private).length,1);
  const list=await request('/api/posts');assert.equal(list.body.length,1);
  assert.ok(!JSON.stringify(list.body).includes(token));assert.ok(!JSON.stringify(list.body).includes('recorded_at'));assert.ok(!JSON.stringify(list.body).includes('gps_private'));
  const uploaded=Buffer.from(await (await fetch(base+post.image_url)).arrayBuffer());
  const meta=await sharp(uploaded).metadata();assert.equal(meta.exif,undefined);
  assert.equal((await request(`/api/posts/${post.id}`,'PATCH',{description:'編集'},'invalid')).status,403);
  assert.equal((await request(`/api/posts/${post.id}`,'DELETE',null,'invalid')).status,403);
  assert.equal((await request(`/api/posts/${post.id}`,'PATCH',{description:'変更後'},token)).status,200);
  assert.equal((await request(`/api/posts/${post.id}`)).body.post.description,'変更後');
  assert.equal((await request(`/api/posts/${post.id}`,'DELETE',null,token)).status,200);
  assert.equal((await request(`/api/posts/${post.id}`)).status,404);
  assert.equal((await fetch(base+post.image_url)).status,404);
});
test('不正な座標・画像・GPSと異なるオリジンを拒否',async()=>{
  const input=await fixture();
  for(const change of [{latitude:91},{description:''},{image:'data:image/svg+xml;base64,PHN2Zz4='},{samples:[{latitude:0,longitude:0,accuracy:-1,recorded_at:Date.now()}]}])assert.equal((await request('/api/posts','POST',{...input,...change})).status,400);
  const response=await fetch(base+'/api/posts',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://attacker.example'},body:JSON.stringify(input)});assert.equal(response.status,403);
});
test('端末時計がサーバーとずれていても投稿を受理し、基準時刻から離れた測位だけでは拒否しない',async()=>{
  const input=await fixture();
  const skewedNow=Date.now()-3_600_000;
  const skewed=await request('/api/posts','POST',{...input,client_now:skewedNow,samples:[{latitude:35.68,longitude:139.76,accuracy:10,recorded_at:skewedNow}]});
  assert.equal(skewed.status,201);
  assert.equal(skewed.body.post.gps.status,'consistent');

  // client_nowが無くサーバー時刻と大きく離れた測位でも投稿は保存しGPSのみ判定不可にする
  const stale=await request('/api/posts','POST',{...input,samples:[{latitude:35.68,longitude:139.76,accuracy:10,recorded_at:skewedNow}]});
  assert.equal(stale.status,201);
  assert.equal(stale.body.post.gps.status,'unknown');

  assert.equal((await request('/api/posts','POST',{...input,client_now:'invalid'})).status,400);
  await request('/api/posts/'+skewed.body.post.id,'DELETE',null,skewed.body.management_token);
  await request('/api/posts/'+stale.body.post.id,'DELETE',null,stale.body.management_token);
});
test('6MBを超える写真と9MBを超える送信データは413で拒否する',async()=>{
  const input=await fixture();
  // 6MB超の画像はデコード後のサイズ検査で拒否する
  const overPhoto={...input,image:'data:image/jpeg;base64,'+Buffer.alloc(6_000_001).toString('base64')};
  assert.equal((await request('/api/posts','POST',overPhoto)).status,413);
  // 7MBの画像をBase64化した約9.3MBの送信データはリクエストボディ上限で拒否する
  const overBody={...input,image:'data:image/jpeg;base64,'+Buffer.alloc(7_000_000).toString('base64')};
  assert.equal((await request('/api/posts','POST',overBody)).status,413);
});
test('同一地点履歴とAI未設定状態を表示しDB再オープン後も保存される',async()=>{
  const a=(await request('/api/posts','POST',await fixture())).body.post;
  const b=(await request('/api/posts','POST',await fixture())).body.post;
  await new Promise(resolve=>setImmediate(resolve));
  const detail=(await request(`/api/posts/${a.id}`)).body;
  assert.equal(detail.history.length,2);assert.equal(detail.post.ai.status,'unavailable');
  const second=await createApp(dir);assert.equal(second.db.prepare('SELECT count(*) AS n FROM posts').get().n,2);second.db.close();
  const original=process.env.OPENAI_API_KEY;delete process.env.OPENAI_API_KEY;
  try{assert.equal((await compareImages('unused','unused')).status,'unavailable');}finally{if(original)process.env.OPENAI_API_KEY=original;}
  assert.ok(b.id);
});
test('AI画像比較の成功・不正応答・タイムアウト相当の失敗（モック）',async()=>{
  const old=process.env.OPENAI_API_KEY;process.env.OPENAI_API_KEY='test-only';
  const file=path.join(dir,'images',(await request('/api/posts')).body[0].id+'.jpg');
  try {
    let sent;
    const result=await compareImages(file,file,async(url,options)=>{sent=JSON.parse(options.body);return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({result:'consistent',reason:'道路の特徴が共通しています。'})}}]})};});
    assert.equal(result.result,'consistent');assert.equal(sent.messages[1].content.length,2);assert.equal(sent.store,false);
    assert.equal((await compareImages(file,file,async()=>{throw new Error('timeout');})).status,'unavailable');
    assert.equal((await compareImages(file,file,async()=>({ok:true,json:async()=>({choices:[{message:{content:'{"result":"truth","reason":"bad"}'}}]})}))).status,'unavailable');
    assert.equal((await compareImages(file,null)).status,'unavailable');
  }finally{if(old)process.env.OPENAI_API_KEY=old;else delete process.env.OPENAI_API_KEY;}
});

test('被災状況は同意時のみ写真と説明文から推定し、編集前の結果は破棄する', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.OPENAI_API_KEY;
  const calls = [];
  process.env.OPENAI_API_KEY = 'test-only';
  globalThis.fetch = (url, options) => {
    if (url !== 'https://api.openai.com/v1/chat/completions') return originalFetch(url, options);
    return new Promise(resolve => calls.push({ input: JSON.parse(options.body), resolve }));
  };
  const waitFor = async predicate => {
    for (let i = 0; i < 100; i++) {
      const value = await predicate();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('解析結果の待機時間を超過しました');
  };
  const reply = (call, category) => call.resolve({ ok: true, json: async () => ({
    choices: [{ message: { content: JSON.stringify({ category, level: 'caution', reason: '投稿と写真に道路の被害が見られます。' }) } }]
  }) });
  try {
    const input = await fixture();
    const skipped = await request('/api/posts', 'POST', input);
    assert.equal(skipped.body.post.hazard, undefined);
    assert.equal(calls.length, 0);

    const created = await request('/api/posts', 'POST', { ...input, hazard_consent: true });
    const { post, management_token: token } = created.body;
    assert.equal(post.hazard.status, 'pending');
    const route = '/api/posts/' + post.id;
    const first = await waitFor(() => calls[0]);
    assert.equal(first.input.messages[1].content[0].text, input.description);
    assert.match(first.input.messages[1].content[1].image_url.url, /^data:image\/jpeg;base64,/);

    const edited = await request(route, 'PATCH', { description: '道路に倒木があります。' }, token);
    assert.equal(edited.body.hazard.status, 'pending');
    const second = await waitFor(() => calls[1]);
    assert.equal(second.input.messages[1].content[0].text, '道路に倒木があります。');
    reply(first, 'flood');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await request(route)).body.post.hazard.status, 'pending');

    reply(second, 'road');
    const result = await waitFor(async () => {
      const { body } = await request('/api/posts');
      const hazard = body.find(p => p.id === post.id).hazard;
      return hazard.status === 'complete' && hazard;
    });
    assert.equal(result.category, 'road');
    assert.equal(result.level, 'caution');
    await request(route, 'DELETE', null, token);
    await request('/api/posts/' + skipped.body.post.id, 'DELETE', null, skipped.body.management_token);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
  }
});

test('位置情報を確認した真偽投票を集計し、同じブラウザの投票は上書きする', async () => {
  const created = await request('/api/posts', 'POST', await fixture());
  assert.equal(created.status, 201);
  const { post, management_token } = created.body;
  const route = '/api/posts/' + post.id;
  const voter = 'a'.repeat(64), otherVoter = 'b'.repeat(64);
  const vote = (key, choice) => request(route + '/vote', 'PUT', { voter: key, choice, samples:[0,4000,8000].map(offset=>({latitude:post.latitude,longitude:post.longitude,accuracy:10,recorded_at:Date.now()-8000+offset})) });
  try {
    assert.equal((await request(route)).body.post.photo_votes, undefined);
    assert.equal((await vote(voter, 'unknown')).status, 400);
    assert.equal((await request(route+'/vote','PUT',{voter,choice:'genuine'})).status,403);
    const makeSamples=(latitude=post.latitude)=>[0,4000,8000].map(offset=>({
      latitude,longitude:post.longitude,accuracy:10,recorded_at:Date.now()-8000+offset
    }));
    const near=await request(route+'/vote-location','POST',{samples:makeSamples()});
    assert.equal(near.body.status,'verified');
    assert.equal((await request(route+'/vote-location','POST',{samples:makeSamples(post.latitude+0.006)})).body.status,'away');
    assert.equal((await request(route+'/vote','PUT',{voter,choice:'genuine',samples:makeSamples(post.latitude+0.006)})).status,403);
    assert.equal((await vote('bad', 'false')).status, 400);
    const assertVotes=(actual,expected)=>{const {activity,...totals}=actual;assert.deepEqual(totals,expected);assert.ok(activity.length>0);};
    const firstVote=await vote(voter,'genuine');
    assert.equal(firstVote.status,200);
    assertVotes(firstVote.body,{genuine:1,false:0,verified_genuine:1,verified_false:0});
    assertVotes((await vote(voter, 'genuine')).body, { genuine: 1, false: 0, verified_genuine:1, verified_false:0 });
    await Promise.all([vote(voter, 'false'), vote(otherVoter, 'genuine')]);
    const detail = await request(route);
    assertVotes(detail.body.post.photo_votes, { genuine: 1, false: 1, verified_genuine:1, verified_false:1 });
    assert.ok(!JSON.stringify(detail.body).includes(voter));
    assert.ok(!JSON.stringify(detail.body).includes('recorded_at'));
    assertVotes((await request('/api/posts')).body.find(p => p.id === post.id).photo_votes, { genuine: 1, false: 1, verified_genuine:1, verified_false:1 });
  } finally {
    await request(route, 'DELETE', null, management_token);
  }
  assert.equal((await vote(voter, 'genuine')).status, 404);
  assert.equal(app.db.prepare('SELECT count(*) AS total FROM photo_votes WHERE post_id=?').get(post.id).total, 0);
});


test('SynthIDの手動確認は投稿者のみ記録でき、公開結果と画像の確認対象を保持する', async () => {
  const created = await request('/api/posts','POST',await fixture());
  const {post,management_token:token} = created.body;
  const route = '/api/posts/' + post.id;
  const review = {result:'detected',tool:'detector',image_source:'original',note:'Google AIの透かしが検出されたとの表示',confirmed:true};
  try {
    assert.equal((await request(route+'/synthid-review','PUT',review,'invalid')).status,403);
    for (const changes of [{result:'real'},{tool:'other'},{image_source:'other'},{note:''},{confirmed:false}]) {
      assert.equal((await request(route+'/synthid-review','PUT',{...review,...changes},token)).status,400);
    }
    const saved = await request(route+'/synthid-review','PUT',review,token);
    assert.equal(saved.status,200);
    assert.equal(saved.body.method,'manual');
    assert.equal(saved.body.reviewer,'post_owner');
    assert.ok(Number.isFinite(Date.parse(saved.body.recorded_at)));
    const detail = (await request(route)).body.post;
    assert.equal(detail.synthid_review.result,'detected');
    assert.equal(detail.synthid_review.image_source,'original');
    assert.equal(detail.description,post.description);
    assert.deepEqual(detail.provenance,post.provenance);
    const changed=await request(route+'/synthid-review','PUT',{...review,result:'not_detected',tool:'gemini',image_source:'published'},token);
    assert.equal(changed.status,200);
    assert.equal((await request('/api/posts')).body.find(item=>item.id===post.id).synthid_review.result,'not_detected');
    assert.equal((await request(route+'/synthid-review','PUT',{...review,result:'inconclusive'},token)).status,200);
  } finally { await request(route,'DELETE',null,token); }
  assert.equal((await request(route+'/synthid-review','PUT',review,token)).status,404);
});


test('表示期限は種類別で、期限ちょうどに履歴へ移り、解消を優先する', async () => {
  const { postLifecycle } = await import('../public/lifecycle.js');
  const start = Date.parse('2026-11-24T00:00:00Z');
  for (const [category, hours] of Object.entries({fire:6,flood:24,utility:24,road:72,landslide:168,building:168,unknown:24})) {
    const post = {created_at:new Date(start).toISOString(),hazard:{category}};
    assert.equal(postLifecycle(post,start + hours*3600000-1).status,'active');
    assert.equal(postLifecycle(post,start + hours*3600000).status,'expired');
  }
  const post = {created_at:new Date(start).toISOString(),last_confirmed_at:new Date(start+3600000).toISOString()};
  assert.equal(postLifecycle(post,start+24*3600000).status,'active');
  assert.equal(postLifecycle({...post,resolved_at:new Date(start).toISOString()},start).status,'resolved');
});

test('GPS取得は継続して直近30秒のサンプルだけ保持し、一時エラーやタイムアウトでデータを失わない', async () => {
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('function stopGPS()');
  const end = source.indexOf("$('new-post').onclick", start);
  let onSuccess, onError, watchOptions, clearedWatch = false, pointMoves = 0;
  const timers = [], clearedTimers = [];
  const gpsState = { textContent: '' };
  const context = {
    watch: null, gpsTimer: null, gpsStaleTimer: null, samples: [], gpsPositioned: false, manualPoint: false,
    $: id => id === 'gps-state' ? gpsState : null,
    setPoint: () => { pointMoves++; }, map: { setView: () => {} },
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout: id => { if (id) clearedTimers.push(id); },
    navigator: { geolocation: {
      watchPosition: (ok, err, opts) => { onSuccess = ok; onError = err; watchOptions = opts; return 1; },
      clearWatch: () => { clearedWatch = true; }
    } }
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end) + 'startGPS();', context);
  assert.equal(watchOptions.timeout, 30000);

  // 未取得のまま30秒経過したときは案内を表示しつつ監視は止めない
  timers.find(t => t.delay === 30000).fn();
  assert.equal(clearedWatch, false);
  assert.match(gpsState.textContent, /取得できませんでした/);

  // 未来時刻の測位は無視し、初回測位の阻害を防ぐ
  onSuccess({ coords: { latitude: 35.68, longitude: 139.76, accuracy: 12 }, timestamp: Date.now() + 10000 });
  assert.equal(context.samples.length, 0);

  onSuccess({ coords: { latitude: 35.68, longitude: 139.76, accuracy: 12 }, timestamp: 1000 });
  assert.equal(context.samples.length, 1);
  assert.equal(pointMoves, 1);
  assert.match(gpsState.textContent, /取得中：1件（直近30秒）/);

  // 一時エラーやタイムアウトが発生しても取得済みデータを維持して待機を続ける
  onError({ code: 3 });
  assert.equal(clearedWatch, false);
  assert.match(gpsState.textContent, /取得中：1件（直近30秒）/);

  // 30秒を超えて入力が続いていた場合は古いサンプルを捨てて直近30秒分だけを残す
  onSuccess({ coords: { latitude: 35.6801, longitude: 139.7601, accuracy: 10 }, timestamp: 25000 });
  onSuccess({ coords: { latitude: 35.6802, longitude: 139.7602, accuracy: 8 }, timestamp: 45000 });
  assert.deepEqual([...context.samples.map(s => s.recorded_at)], [25000, 45000]);
  assert.match(gpsState.textContent, /取得中：2件（直近30秒）/);

  // 同一タイムスタンプの重複と最新値より古いキャッシュ測位は無視する
  onSuccess({ coords: { latitude: 35.6802, longitude: 139.7602, accuracy: 8 }, timestamp: 45000 });
  onSuccess({ coords: { latitude: 35.68, longitude: 139.76, accuracy: 20 }, timestamp: 30000 });
  assert.deepEqual([...context.samples.map(s => s.recorded_at)], [25000, 45000]);

  // ウィンドウが1件に戻っても初回の自動座標セットは再実行しない
  onSuccess({ coords: { latitude: 35.6803, longitude: 139.7603, accuracy: 9 }, timestamp: 80000 });
  assert.deepEqual([...context.samples.map(s => s.recorded_at)], [80000]);
  assert.equal(pointMoves, 1);

  // 90秒間更新が途切れたときは再取得を促す案内を表示する
  timers.filter(t => t.delay === 90000).at(-1).fn();
  assert.match(gpsState.textContent, /測位の更新が止まっています/);
  assert.match(gpsState.textContent, /GPSを再取得/);

  // 許可拒否のときだけ即時に監視を停止する
  clearedWatch = false;
  clearedTimers.length = 0;
  vm.runInContext('startGPS();', context);
  onError({ code: 1 });
  assert.equal(clearedWatch, true);
  assert.ok(clearedTimers.length > 0);
  assert.match(gpsState.textContent, /許可されていません/);
});

test('詳細パネルを開くと投稿地点へ地図が移動し、「地図でこの場所を見る」でも再移動する', async () => {
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function showDetail(id)');
  const end = source.indexOf('//管理リンクと起動', start);
  const post = {
    id: 'one', image_url: '/images/one.jpg', created_at: '2026-12-01T00:00:00Z',
    latitude: 35.6812, longitude: 139.7671, description: '現地報告',
    gps: { label: 'GPS', reason: 'GPS理由' }, ai: { reason: '比較理由' },
    metadata: { status: '確認できない', warnings: [] }
  };
  let moved = null;
  const content = { innerHTML: '', onclick: null };
  const dialog = {
    open: false,
    show() { this.open = true; },
    close() { this.open = false; },
    addEventListener() {}
  };
  const context = {
    activeDetail: null, activeDetailPost: null, mapMovedByUser: false,
    $: id => id === 'detail-content' ? content : dialog,
    api: async () => ({ post, history: [], priority: [] }),
    stopVoteLocation: () => {}, date: s => s, escape: s => String(s ?? ''),
    lifecycleHTML: () => '', photoVoteSection: () => '', verificationSummaryHTML: () => '',
    hazardDetails: () => '', provenanceHTML: () => '', synthidReviewHTML: () => '',
    streetviewHTML: () => '', aiLabel: () => '', photoTimeLabel: () => '', photoLocationHTML: () => '',
    map: { setView: (coords, zoom) => { moved = { coords, zoom }; } },
    toast: message => assert.fail(message)
  };
  vm.createContext(context);
  await vm.runInContext(source.slice(start, end) + 'showDetail("one");', context);
  assert.match(content.innerHTML, /data-focus-map/);
  assert.equal(dialog.open, true);

  // 詳細を開いた時点で投稿地点へ地図が移動している
  assert.equal(moved.coords[0], 35.6812);
  assert.equal(moved.coords[1], 139.7671);
  moved = null;

  // ボタンを押すと詳細パネルは開いたまま該当座標へ地図を移動する
  content.onclick({ target: { closest: selector => selector === '[data-focus-map]' ? {} : null } });
  assert.equal(dialog.open, true);
  assert.equal(context.mapMovedByUser, true);
  assert.equal(moved.coords[0], 35.6812);
  assert.equal(moved.coords[1], 139.7671);
  assert.equal(moved.zoom, 16);
});

test('複数オリジン・リバースプロキシの許可判定と表示期限ラベルの文言を検証', async () => {
  const multi = parseAllowedOrigins({
    APP_ORIGIN: 'https://disaster.reesuke.com/, https://adv-ex2-map-diseater.web.app',
    APP_ALLOWED_ORIGINS: 'https://adv-ex2-map-diseater.firebaseapp.com'
  });
  assert.equal(multi.has('https://disaster.reesuke.com'), true);
  assert.equal(multi.has('https://adv-ex2-map-diseater.web.app'), true);
  assert.equal(multi.has('https://adv-ex2-map-diseater.firebaseapp.com'), true);
  assert.equal(multi.has('https://attacker.example'), false);

  const proxied = parseAllowedOrigins({}, { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'disaster.reesuke.com' });
  assert.equal(proxied.has('https://disaster.reesuke.com'), true);

  const now = Date.parse('2026-12-08T00:00:00Z');
  const activePost = { created_at: new Date(now).toISOString(), hazard: { category: 'flood' } };
  assert.equal(lifecycleLabel(activePost, now), '現在の投稿に表示中');
  assert.equal(lifecycleLabel(activePost, now + 24 * 3600000), '期限切れ・現在の状況は未確認');

  // 表示期限の案内文が期限内と期限切れの両方で意味の通じる表現になるか確認する
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const fnCode = source.slice(source.indexOf('function lifecycleHTML(post)'));
  const ctx = {
    postLifecycle: p => ({ status: p._expired ? 'expired' : 'active', expires_at: '2026-12-09T00:00:00Z' }),
    lifecycleLabel: p => p._expired ? '期限切れ・現在の状況は未確認' : '現在の投稿に表示中',
    date: () => '2026/12/09 09:00',
    escape: s => String(s),
    $: () => ({}),
    api: async () => ({}),
    refresh: async () => {},
    toast: () => {},
    setFormError: () => {}
  };
  vm.createContext(ctx);
  vm.runInContext(fnCode.slice(0, fnCode.indexOf("$('detail-content').addEventListener")), ctx);
  const activeHtml = ctx.lifecycleHTML({ ...activePost, _expired: false });
  assert.match(activeHtml, /現在の投稿に表示中/);
  assert.match(activeHtml, /過去の投稿/);
  assert.match(activeHtml, /復旧を意味しません/);
  const expiredHtml = ctx.lifecycleHTML({ ...activePost, _expired: true });
  assert.match(expiredHtml, /自動表示期間/);
  assert.match(expiredHtml, /過去の投稿/);
});

test('場所選択モード中は既存エリアやピンをクリックしても経過・詳細を開かない', async () => {
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const bindCode = source.slice(
    source.indexOf('function bindIncidentInfo('),
    source.indexOf('// 複数件の投稿が集まるインシデントについて')
  );
  const pickCode = source.slice(
    source.indexOf('function setPickingMode('),
    source.indexOf('function cleanupCompose(')
  );
  const classes = new Set();
  const returnButton = { hidden: true };
  let closedPopups = 0, openedIncidents = 0, clickHandler = null;
  const fakeLayer = {
    bindTooltip() { return this; },
    on(event, fn) { if (event === 'click') clickHandler = fn; return this; }
  };
  const ctx = {
    picking: false,
    $: id => id === 'return-compose' ? returnButton : {},
    window: { matchMedia: () => ({ matches: false }) },
    map: {
      getContainer: () => ({ classList: { toggle: (name, on) => on ? classes.add(name) : classes.delete(name) } }),
      closePopup: () => { closedPopups++; }
    },
    showIncident: () => { openedIncidents++; }
  };
  vm.createContext(ctx);
  vm.runInContext(bindCode + pickCode, ctx);

  ctx.bindIncidentInfo(fakeLayer, 'ラベル', { id: 'g1' });
  ctx.setPickingMode(true);
  assert.equal(ctx.picking, true);
  assert.equal(returnButton.hidden, false);
  assert.equal(classes.has('picking-location'), true);
  assert.equal(closedPopups, 1);

  // 場所選択中にエリアクリックが発火しても経過画面を開かない
  clickHandler();
  assert.equal(openedIncidents, 0);

  // 場所選択を解除すると通常どおり開く
  ctx.setPickingMode(false);
  assert.equal(returnButton.hidden, true);
  assert.equal(classes.has('picking-location'), false);
  clickHandler();
  assert.equal(openedIncidents, 1);
});


test('授業用の投稿は5件を超えて受け付け、投票と位置確認の連続送信には待ち時間を返す',async()=>{
  const created=await request('/api/posts','POST',await fixture());
  const {post,management_token}=created.body;
  const voter='d'.repeat(64),client='e'.repeat(64),other='f'.repeat(64);
  const route='/api/posts/'+post.id;
  const send=async(path,value,id=client)=>{
    const response=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json','X-Client-Id':id},body:JSON.stringify(value)});
    return {status:response.status,retry:response.headers.get('retry-after'),body:await response.json()};
  };
  const posted=[];
  try{
    const makeSamples=()=>[0,4000,8000].map(offset=>({latitude:post.latitude,longitude:post.longitude,accuracy:10,recorded_at:Date.now()-8000+offset}));
    for(let i=0;i<5;i++){
      const result=await request(route+'/vote','PUT',{voter,choice:i%2?'false':'genuine',samples:makeSamples()});
      assert.equal(result.status,200);
      assert.equal(result.body.genuine+result.body.false,1);
      assert.ok(Number.isFinite(Date.parse(result.body.activity[0].at)));
    }
    assert.equal((await request(route+'/vote','PUT',{voter,choice:'false',samples:makeSamples()})).status,429);
    const totals=(await request(route)).body.post.photo_votes;
    assert.equal(totals.genuine,1);
    assert.equal(totals.false,0);
    for(let i=0;i<5;i++){
      const result=await send('/api/posts',await fixture());
      assert.equal(result.status,201);
      posted.push(result.body);
    }
    const sixth=await send('/api/posts',await fixture());
    assert.equal(sixth.status,201);
    posted.push(sixth.body);
    const independent=await send('/api/posts',await fixture(),other);
    assert.equal(independent.status,201);
    posted.push(independent.body);
    for(let i=0;i<40;i++) assert.equal((await send(route+'/vote-location',{samples:[]})).status,200);
    const denied=await send(route+'/vote-location',{samples:[]});
    assert.equal(denied.status,429);
    assert.ok(Number(denied.retry)>0);
    assert.match(denied.body.error,/秒後/);
  }finally{
    for(const item of posted) await request('/api/posts/'+item.post.id,'DELETE',null,item.management_token);
    await request(route,'DELETE',null,management_token);
  }
});

