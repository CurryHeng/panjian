const test = require('node:test');
const assert = require('node:assert/strict');
const {loadDraft} = require('../app/static/draft-loader.js');
const example = require('../docs/timeline-integration-example.json');
const {planClips} = require('../app/static/mix-preview.js');
const assets = example.timeline.assets;
test('load source time once, keep transition, soundtrack and local impact', () => {
  const result = loadDraft(example, 'example_project', 7, assets);
  assert.equal(result.clips[1].focus_highlight.impact,106.6);
  assert.equal(result.music.start,1);
  assert.equal(result.music.music_volume,.48);
  assert.equal(result.cuts[0].override,'fade');
  const plan = planClips(result.clips,[{duration:.3}]);
  assert.equal(plan[1].outputStart,3);
  assert.equal(Math.round(plan[1].outputEnd*1000),5347);
});
test('reject stale drafts, foreign media, holes and invalid effects', () => {
  assert.throws(()=>loadDraft(example,'example_project',8,assets));
  assert.throws(()=>loadDraft(example,'example_project',7,assets.slice(1)));
  for (const extra of [{timeline_start_ms:5000},{source_out_ms:118000},{speed_segments:[]},
    {focus_highlight:{x:0,y:0,zoom:2,impact_ms:106600}}]){
    const draft=structuredClone(example);
    Object.assign(draft.timeline.tracks[0].clips[1],extra);
    assert.throws(()=>loadDraft(draft,'example_project',7,assets));
  }
});
test('per-clip gain remains independent of BGM master gain', () => {
  const draft=structuredClone(example);
  draft.timeline.tracks[0].clips[0].gain=0;
  const result=loadDraft(draft,'example_project',7,assets);
  assert.equal(result.clips[0].gain,0);
  assert.equal(result.clips[1].gain,.65);
  assert.equal(result.music.original_volume,1);
});
