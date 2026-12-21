const {test} = require('node:test');
const assert = require('node:assert/strict');
const {planClips,locate,musicPosition,musicGain} = require('../app/static/mix-preview.js');
const {catchFraming} = require('../app/static/catch-highlight.js');
const near = (a,b) => assert.ok(Math.abs(a-b)<0.00001,`${a} != ${b}`);
test('a catch plays at 0.3× on contact and restores the full frame afterwards', () => {
  const catch_highlight = {kind: 'sky', impact: 11, x: 0.9, y: 0.6, zoom: 4};
  const [clip] = planClips([{start: 10.25, end: 11.85, catch_highlight}]);
  assert.ok(clip.outputEnd < 5);
  near(clip.sections[2].speed, 0.3);
  near(locate([clip], clip.sections[2].outputStart + 0.14 / 0.3).source, 11);
  assert.deepEqual(catchFraming(catch_highlight, 11), {x: 0.75, y: 0.475, size: 0.25});
  assert.equal(catchFraming(catch_highlight, 11.8).size, 1);
});

test('an Agent edit follows source-frame centers and uses the configured slow interval', () => {
  const effect = {impact: 4.5, x: .4, y: .5, zoom: 2, slow_before: .2, slow_after: .35, slow_rate: .35,
    track: [{time: 4.2, x: .3, y: .5}, {time: 4.5, x: .4, y: .5}, {time: 4.9, x: .6, y: .5}]};
  const [planned] = planClips([{start: 3.8, end: 5.3, catch_highlight: effect}]);
  assert.equal(planned.sections[2].start, 4.3);
  assert.equal(planned.sections[2].end, 4.85);
  assert.equal(planned.sections[2].speed, .35);
  assert.ok(catchFraming(effect, 4.7).x > catchFraming(effect, 4.5).x);
  assert.equal(catchFraming(effect, 5.2).size, 1);
});
test('reordered and mixed-speed clips map output time to the correct source',() => {
  const plan = planClips([{start:90,end:92,speed:0.5},{start:10,end:16,speed:2},{start:0,end:1}]);
  assert.deepEqual(plan.map(c=>[c.outputStart,c.outputEnd]),[[0,4],[4,7],[7,8]]);
  assert.deepEqual(locate(plan,4),{index:1,position:4,source:10});
  assert.deepEqual(locate(plan,5),{index:1,position:5,source:12});
  assert.deepEqual(locate(plan,100),{index:2,position:8,source:1});
  assert.deepEqual(locate(plan,-1),{index:0,position:0,source:90});
  assert.equal(locate([],0),null);
});
test('old clips default to original speed, invalid timings and speeds are rejected',() => {
  assert.equal(planClips([{start:1,end:3}])[0].outputEnd,2);
  for (const c of [{start:0,end:0},{start:-1,end:1},{start:0,end:1,speed:0},{start:0,end:1,speed:2.1},{start:0,end:Infinity},{start:0,end:1,speed:NaN}]) assert.throws(()=>planClips([c]));
});
test('music trim preserves the opposite edge and move preserves both source points',()=>{
  const {editMusicClip}=require('../app/static/music-clip.js');
  const clip={timeline_start:2,start:1,duration:4};
  assert.deepEqual(editMusicClip(clip,'move',1.23,8),{...clip,timeline_start:3.23});
  assert.deepEqual(editMusicClip(clip,'move',-5,8),{...clip,timeline_start:0});
  const cut=editMusicClip(clip,'left',1.5,8);
  assert.deepEqual(cut,{timeline_start:3.5,start:2.5,duration:2.5});
  assert.deepEqual(editMusicClip(cut,'left',-1.5,8),clip);
  assert.deepEqual(editMusicClip(clip,'left',-10,8),{timeline_start:1,start:0,duration:5});
  assert.deepEqual(editMusicClip(clip,'right',9,8),{...clip,duration:7});
  assert.deepEqual(editMusicClip(clip,'right',-9,8),{...clip,duration:0.1});
});
test('moving and trimming an existing loop keeps the repeated audio',()=>{
  const {editMusicClip}=require('../app/static/music-clip.js');
  const clip={timeline_start:0,start:.3,duration:6};
  assert.deepEqual(editMusicClip(clip,'move',2,1,true),{...clip,timeline_start:2});
  const cut=editMusicClip(clip,'left',2.9,1,true);
  assert.deepEqual(cut,{timeline_start:2.9,start:.2,duration:3.1});
  assert.deepEqual(editMusicClip(cut,'left',-2.9,1,true),clip);
});
test('music and fades only play inside the placed interval',()=>{
  const mix={timeline_start:2,duration:3,fade_in:1,fade_out:1,music_volume:1};
  for(const [t,v] of [[1,0],[2,0],[2.5,.5],[3,1],[4.5,.5],[5,0],[6,0]]) near(musicGain(t,9,mix),v);
  near(musicGain(1,9,{...mix,fade_in:0}),0);
  near(musicGain(4.5,9,{...mix,fade_out:0}),1);
  near(musicGain(5,9,{...mix,fade_out:0}),0);
});
test('music starts at offset, loops from the beginning and stays at original tempo',() => {
  near(musicPosition(0,9,10),9); near(musicPosition(1,9,10),0);
  near(musicPosition(23,9,10),2);
});
test('fades match export clipping for short mixes; original gain is independent',() => {
  const mix = {music_volume:0.8,original_volume:0.3,fade_in:2,fade_out:2};
  near(musicGain(0,10,mix),0); near(musicGain(1,10,mix),0.4);
  near(musicGain(5,10,mix),0.8); near(musicGain(9,10,mix),0.4); near(musicGain(10,10,mix),0);
  near(musicGain(0.25,1,mix),0.4); near(musicGain(0.5,1,mix),0.8);
  near(musicGain(0,2,{...mix,fade_in:0,fade_out:0}),0.8);
});

test('piecewise slow-fast timing matches source positions without flattening the ramp',()=>{
 const plan=planClips([{start:10,end:13,speed:1,speed_plan:[{start:10,end:11,speed:0.5},{start:11,end:13,speed:2}]}]);
 near(plan[0].outputEnd,3);
 near(locate(plan,1).source,10.5);near(locate(plan,2).source,11);near(locate(plan,2.5).source,12);
 assert.throws(()=>planClips([{start:0,end:2,speed_plan:[{start:1,end:2,speed:1}]}]));
});

test('the next clip is already inside its first speed section after a transition', () => {
  const plan = planClips([
    {start: 0, end: 2},
    {start: 10, end: 12, speed_plan: [
      {start: 10, end: 11, speed: 0.5}, {start: 11, end: 12, speed: 2},
    ]},
  ], [{duration: 0.3}]);
  near(plan[1].outputStart, 1.7);
  near(plan[1].outputEnd, 4.2);
  near(locate(plan, 2).source, 10.15);
});
