import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {voterLocationResult} from '../src/domain.js';
const point={latitude:35,longitude:139}, now=Date.now();
const samples=(changes={})=>[0,4000,8000].map(offset=>({...point,accuracy:10,recorded_at:now-8000+offset,...changes}));

test('500m以内を精度込みで確認し、遠方・境界・古い測位を拒否する',()=>{
  assert.equal(voterLocationResult(point,samples(),now).status,'verified');
  assert.equal(voterLocationResult(point,samples({latitude:35.004}),now).status,'verified');
  assert.equal(voterLocationResult(point,samples({latitude:35.006}),now).status,'away');
  assert.equal(voterLocationResult(point,samples({accuracy:100}),now).status,'unknown');
  assert.equal(voterLocationResult(point,samples({latitude:35.00445,accuracy:10}),now).status,'unknown');
  assert.equal(voterLocationResult(point,samples().slice(0,1),now).status,'unknown');
  assert.equal(voterLocationResult(point,samples({recorded_at:now}),now).status,'unknown');
  assert.equal(voterLocationResult(point,samples(),now+30000).status,'unknown');
  assert.equal(voterLocationResult(point,samples({recorded_at:now+6000}),now).status,'unknown');
  assert.equal(voterLocationResult(point,samples({latitude:NaN}),now).status,'unknown');
  assert.equal(voterLocationResult(point,undefined,now).status,'unknown');
  const moved=samples();
  moved[2]={...moved[2],latitude:35.006};
  assert.equal(voterLocationResult(point,moved,now).status,'away');
  const jumps=Array.from({length:7},(_,i)=>({...point,latitude:i%2?36:35,accuracy:10,recorded_at:now-18000+i*3000}));
  assert.equal(voterLocationResult(point,jumps,now+10000).status,'unknown');
});

test('継続測位で範囲外・更新停止時に投票を止め、遅い応答で再有効化しない', async () => {
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const code=source.slice(source.indexOf('let voteLocation = null;'),source.indexOf('function photoVoteSection(post)'));
  const buttons=[{dataset:{photoVote:"genuine"}},{dataset:{photoVote:"false"}}],state={},timers=[];
  let clock=1000,onPosition,onError,cleared=0,result='verified',pending;
  const panel={isConnected:true,querySelector:()=>state,querySelectorAll:()=>buttons};
  const context={AbortSignal,Date:{now:()=>clock},navigator:{geolocation:{
    watchPosition(success,error){onPosition=success;onError=error;return 1;},clearWatch(){cleared++;}
  }},setTimeout(fn,delay){timers.push({fn,delay});return timers.length;},clearTimeout(){},
  api:async()=>pending || {status:result,reason:result}};
  vm.createContext(context);
  vm.runInContext(code+'globalThis.start=startVoteLocation;globalThis.stop=stopVoteLocation;',context);
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  const position=(time,latitude=35)=>{clock=time;onPosition({coords:{latitude,longitude:139,accuracy:10},timestamp:time});};
  context.start(panel,'post');
  assert.ok(buttons.every(button=>!button.disabled));
  position(1000);position(5000);position(9000);
  clock=31000;timers[0].fn();await flush();
  assert.ok(buttons.every(button=>!button.disabled));
  assert.equal(cleared,0);
  result='away';position(34000,35.006);
  assert.ok(buttons.every(button=>!button.disabled));
  await flush();
  assert.equal(state.textContent,'away');
  result='verified';position(36000);await flush();
  assert.ok(buttons.every(button=>!button.disabled));
  let resolvePending;
  pending=new Promise(resolve=>resolvePending=resolve);
  position(40000);
  assert.ok(buttons.every(button=>!button.disabled));
  const expiry=timers.at(-1);
  clock=70000;expiry.fn();
  assert.match(state.textContent,/更新が途切れ/);
  resolvePending({status:'verified',reason:'old success'});await flush();
  assert.ok(buttons.every(button=>!button.disabled));
  assert.match(state.textContent,/更新が途切れ/);
  pending=null;
  position(71000);await flush();
  assert.ok(buttons.every(button=>!button.disabled));
  // GPS時刻がシステム時刻より少し進んでいる場合でも配列の時間幅は30秒以内に収まる
  position(75000);await flush();
  clock=100000;onPosition({coords:{latitude:35,longitude:139,accuracy:10},timestamp:104000});await flush();
  const recorded=Array.from(vm.runInContext('voteLocation.samples.map(item=>item.recorded_at)',context));
  assert.deepEqual(recorded,[75000,104000]);
  assert.ok(recorded.at(-1)-recorded[0]<=30000);
  onError({code:1});
  assert.match(state.textContent,/許可/);
  assert.ok(buttons.every(button=>!button.disabled));
  assert.equal(cleared,1);
});


test('確認中の投票は最後の選択だけを確定し、範囲外・閉じる操作では確定しない', async () => {
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const code=source.slice(source.indexOf('let voteLocation = null;'),source.indexOf('function synthidReviewHTML(post)'));
  const buttons=[{dataset:{photoVote:"genuine"}},{dataset:{photoVote:"false"}}],nodes={
    '#vote-location-state':{},'#vote-pending-state':{},'#photo-vote-summary':{}
  },timers=[],votes=[];
  let clock=1000,onPosition,onError,resolveLocation;
  const panel={isConnected:true,querySelector:selector=>nodes[selector],querySelectorAll:()=>buttons};
  const context={AbortSignal,Date:{now:()=>clock},navigator:{geolocation:{
    watchPosition(success,error){onPosition=success;onError=error;return 1;},clearWatch(){}
  }},setTimeout(fn,delay){timers.push({fn,delay});return timers.length;},clearTimeout(){},
  localStorage:{getItem:()=> 'a'.repeat(64)},posts:[],activeDetail:null,
  photoVoteSummary:()=> 'saved',toast(){},
  api:async(url,options)=>{
    if(url.endsWith('/vote-location'))return new Promise(resolve=>resolveLocation=resolve);
    votes.push(JSON.parse(options.body).choice);
    return {genuine:0,false:1};
  }};
  vm.createContext(context);
  vm.runInContext(code+'globalThis.select=submitPhotoVote;globalThis.stop=stopVoteLocation;',context);
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  const position=time=>{clock=time;onPosition({coords:{latitude:35,longitude:139,accuracy:10},timestamp:time});};
  await context.select('genuine',panel,'post');
  assert.match(nodes['#vote-pending-state'].textContent,/仮受付/);
  assert.equal(votes.length,0);
  await context.select('false',panel,'post');
  position(1000);position(5000);position(9000);
  await flush();
  assert.equal(votes.length,0);
  resolveLocation({status:'verified',reason:'near'});
  await flush();
  assert.deepEqual(votes,['false']);
  assert.match(nodes['#vote-pending-state'].textContent,/確定しました/);
  position(13000);await flush();
  resolveLocation({status:'verified',reason:'near'});await flush();
  assert.equal(votes.length,1);

  context.stop();
  clock=20000;
  await context.select('genuine',panel,'post');
  position(20000);position(24000);position(28000);await flush();
  resolveLocation({status:'away',reason:'far'});await flush();
  assert.match(nodes['#vote-pending-state'].textContent,/取り消し/);
  assert.equal(votes.length,1);

  context.stop();
  clock=40000;
  await context.select('genuine',panel,'post');
  position(40000);position(44000);position(48000);await flush();
  context.stop();
  resolveLocation({status:'verified',reason:'late'});await flush();
  assert.equal(votes.length,1);
  assert.match(nodes['#vote-pending-state'].textContent,/取り消し/);

  clock=60000;
  await context.select('genuine',panel,'post');
  onError({code:1});
  assert.match(nodes['#vote-pending-state'].textContent,/取り消し/);
  assert.equal(votes.length,1);
});


test('範囲外で取り消した後も投票を押し直して位置確認から再試行できる', async () => {
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const code=source.slice(source.indexOf('let voteLocation = null;'),source.indexOf('function synthidReviewHTML(post)'));
  const buttons=[{dataset:{photoVote:'genuine'}},{dataset:{photoVote:'false'}}];
  const nodes={'#vote-location-state':{},'#vote-pending-state':{},'#photo-vote-summary':{}};
  const panel={isConnected:true,querySelector:key=>nodes[key],querySelectorAll:()=>buttons};
  let clock=1000,onPosition,watches=0,closed=0,result='away',committed=0;
  const context={AbortSignal,Date:{now:()=>clock},navigator:{geolocation:{
    watchPosition(success){onPosition=success;watches++;return watches;},clearWatch(){closed++;}
  }},setTimeout(){return 1;},clearTimeout(){},localStorage:{getItem:()=> 'a'.repeat(64)},
  posts:[],activeDetail:null,photoVoteSummary:()=>'',toast(){},
  api:async url=>{
    if(url.endsWith('/vote-location'))return {status:result,reason:result};
    committed++;return {genuine:1,false:0};
  }};
  vm.createContext(context);
  vm.runInContext(code+'globalThis.select=submitPhotoVote;',context);
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  const position=time=>{clock=time;onPosition({coords:{latitude:35,longitude:139,accuracy:10},timestamp:time});};
  await context.select('genuine',panel,'one');
  position(1000);position(5000);position(9000);await flush();
  assert.equal(committed,0);
  assert.ok(buttons.every(button=>!button.disabled));
  assert.equal(buttons[0].ariaPressed,'false');
  assert.match(nodes['#vote-pending-state'].textContent,/取り消し/);
  clock=20000;result='verified';
  await context.select('false',panel,'one');
  assert.equal(watches,2);
  assert.equal(closed,1);
  assert.equal(buttons[1].ariaPressed,'true');
  position(20000);position(24000);position(28000);await flush();
  assert.equal(committed,1);
  assert.match(nodes['#vote-pending-state'].textContent,/確定しました/);
});


test('連続するGPS更新でも位置確認通信を2秒に1回へまとめる',async()=>{
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const code=source.slice(source.indexOf('let voteLocation = null;'),source.indexOf('function photoVoteSection(post)'));
  const timers=[],state={},buttons=[{},{}];
  let clock=1000,onPosition,calls=0;
  const panel={isConnected:true,querySelector:()=>state,querySelectorAll:()=>buttons};
  const context={AbortSignal,Date:{now:()=>clock},navigator:{geolocation:{
    watchPosition(success){onPosition=success;return 1;},clearWatch(){}
  }},setTimeout(fn,delay){timers.push({fn,delay});return timers.length;},clearTimeout(){},
    api:async()=>{calls++;return {status:'verified',reason:'near'};}};
  vm.createContext(context);
  vm.runInContext(code+'globalThis.start=startVoteLocation;',context);
  const position=time=>{clock=time;onPosition({coords:{latitude:35,longitude:139,accuracy:10},timestamp:time});};
  const flush=()=>new Promise(resolve=>setImmediate(resolve));
  context.start(panel,'one');
  position(1000);position(5000);position(9000);await flush();
  assert.equal(calls,1);
  position(9500);position(10000);await flush();
  assert.equal(calls,1);
  const check=timers.at(-1);
  assert.equal(check.delay,1000);
  clock=11000;check.fn();await flush();
  assert.equal(calls,2);
});

