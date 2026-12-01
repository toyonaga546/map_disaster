import {test} from 'node:test';
import assert from 'node:assert/strict';
import {voterLocationResult} from '../src/domain.js';
const point={latitude:35,longitude:139}, now=Date.now();
const samples=(changes={})=>[0,4000,8000].map(offset=>({...point,accuracy:10,recorded_at:now-8000+offset,...changes}));
test('投票時の現在地は精度も含めて100m以内で、複数時点を確認する',()=>{
  assert.equal(voterLocationResult(point,samples(),now).status,'verified');
  assert.equal(voterLocationResult(point,samples({latitude:35.003}),now).status,'away');
  assert.equal(voterLocationResult(point,samples({accuracy:100}),now).status,'unknown');
  assert.equal(voterLocationResult(point,samples({latitude:35.00085,accuracy:10}),now).status,'unknown');
  assert.equal(voterLocationResult(point,samples().slice(0,1),now).status,'unknown');
  assert.equal(voterLocationResult(point,samples({recorded_at:now}),now).status,'unknown');
  assert.equal(voterLocationResult(point,samples(),now+121000).status,'unknown');
  assert.equal(voterLocationResult(point,samples({recorded_at:now+6000}),now).status,'unknown');
  assert.equal(voterLocationResult(point,samples({latitude:NaN}),now).status,'unknown');
  assert.equal(voterLocationResult(point,undefined,now).status,'unknown');
  const jumps=Array.from({length:7},(_,i)=>({...point,latitude:i%2?36:35,accuracy:10,recorded_at:now-18000+i*3000}));
  assert.equal(voterLocationResult(point,jumps,now+10000).status,'unknown');
});
test('現在地取得中は投票を止め、確認結果と有効期限に応じてボタンを切り替える', async () => {
  const {readFile}=await import('node:fs/promises');
  const vm=await import('node:vm');
  const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
  const code=source.slice(source.indexOf('let voteLocation = null;'),source.indexOf('function photoVoteSection(post)'));
  const buttons=[{},{}],state={},timers=[];
  let onPosition, onError, savedSamples;
  const panel={isConnected:true,querySelector:()=>state,querySelectorAll:()=>buttons};
  const context={navigator:{geolocation:{
    watchPosition(success,error){onPosition=success;onError=error;return 1;},clearWatch(){}
  }},setTimeout(fn,delay){timers.push({fn,delay});return timers.length;},clearTimeout(){},
  api:async(url,options)=>{savedSamples=JSON.parse(options.body).samples;return {status:'verified',reason:'現地付近を確認しました。'};}};
  vm.createContext(context);
  vm.runInContext(code+'globalThis.start=startVoteLocation;globalThis.stop=stopVoteLocation;',context);
  context.start(panel,'post');
  assert.ok(buttons.every(button=>button.disabled));
  assert.equal(timers[0].delay,30000);
  for(const time of [0,3000,6000]) onPosition({coords:{latitude:35,longitude:139,accuracy:10},timestamp:Date.now()+time});
  await timers[0].fn();
  assert.equal(savedSamples.length,3);
  assert.ok(buttons.every(button=>!button.disabled));
  timers[1].fn();
  assert.ok(buttons.every(button=>button.disabled));
  assert.match(state.textContent,/有効期限/);
  context.start(panel,'post');
  onError({code:1});
  assert.match(state.textContent,/許可/);
  assert.ok(buttons.every(button=>button.disabled));
});

