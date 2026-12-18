const test = require('node:test');
const assert = require('node:assert/strict');
const {planClips, locate} = require('../app/static/mix-preview.js');
const {spans, trim, moveClip, evidence, resizeRamp} = require('../app/static/editor-model.js');

test('visible cuts follow preview through ramp and overlap', () => {
  const plan = planClips([{start:1,end:3,speed_plan:[{start:1,end:2,speed:0.5},{start:2,end:3,speed:1}]},
    {start:5,end:9,speed:2}], [{duration:0.3}]);
  assert.deepEqual(spans(plan), [[0,3],[3,4.7]]);
  assert.equal(locate(plan,3).index,1);
  assert.deepEqual(spans([]),[]);
});
test('trim respects speed, source bounds and locked effects', () => {
  const c = {start:2,end:5,speed:2};
  assert.equal(trim(c,'start',0.6,8),3.2);
  assert.equal(trim(c,'end',3,8),8);
  assert.equal(trim(c,'start',-3,8),0);
  assert.equal(trim(c,'end',-5,8),2.1);
  assert.equal(trim({...c,catch_highlight:{}},'start',1,8),null);
});
test('reorder moves once without losing the intermediate clips', () => {
  const list = ['a','b','c'];
  assert.deepEqual(moveClip(list,0,2),['b','c','a']);
  assert.deepEqual(moveClip(list,2,0),['c','a','b']);
});
test('unknown origin stays unknown, proxy and tail are qualified', () => {
  assert.equal(evidence({notes:''}),'');
  assert.match(evidence({source:'proxy'}),/推断/);
  assert.match(evidence({notes:'含原片末尾10秒，按拍摄习惯保留，非精彩识别结论'}),/片尾/);
});

const ramp = [
  {start:2,end:4,speed:0.5,source:'proxy',reason:'motion_peak'},
  {start:4,end:9,speed:2,source:'proxy',reason:'release'}
];
test('AI trim converts displayed seconds across sections in both directions', () => {
  const clip = {start:2,end:9,speed:1.5,speed_plan:ramp};
  assert.equal(trim(clip,'start',3,10),5);
  assert.equal(trim(clip,'end',-2,10),3.75);
  assert.equal(trim(clip,'end',1,10),10);
  assert.equal(trim(clip,'start',-1,10),1.25);
  assert.equal(trim(clip,'end',-100,10),2.1);
});
test('adjusting an AI edge keeps timing metadata and continuous export coverage', () => {
  const shorter = resizeRamp(ramp,3,8);
  assert.deepEqual(shorter,[{...ramp[0],start:3},{...ramp[1],end:8}]);
  assert.deepEqual(resizeRamp(ramp,5,10),[{...ramp[1],start:5,end:10}]);
  assert.deepEqual(resizeRamp(ramp,0,1),[{...ramp[0],start:0,end:1}]);
  assert.equal(ramp[0].start,2);
  assert.equal(planClips([{start:3,end:8,speed_plan:shorter}])[0].outputEnd,4);
});
