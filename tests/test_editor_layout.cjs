const test = require('node:test');
const assert = require('node:assert/strict');
const {fitEditorPanels} = require('../app/static/editor-layout.js');

test('saved panel proportions follow the available area', () => {
  const ratios = {library:.25, inspector:.2, sequence:.4};
  assert.deepEqual(fitEditorPanels(1500, 800, ratios).sizes,
    {library:375, inspector:300, sequence:320});
  assert.deepEqual(fitEditorPanels(1800, 1000, ratios).sizes,
    {library:450, inspector:360, sequence:400});
});

test('narrowing a window protects all four panels without overwriting preferences', () => {
  const ratios = Object.freeze({library:.48, inspector:.32, sequence:.55});
  const {sizes, min, max} = fitEditorPanels(925, 636, ratios);
  assert.equal(925 - sizes.library - sizes.inspector, 364);
  assert.equal(636 - sizes.sequence, 356);
  for (const key of Object.keys(sizes)) {
    assert.ok(sizes[key] >= min[key]);
    assert.equal(sizes[key], max[key]);
  }
  assert.equal(fitEditorPanels(2000, 1000, ratios).sizes.library, 960);
});

test('invalid saved data falls back to defaults and small panels retain controls', () => {
  const invalid = {library:'0.9', inspector:Infinity, sequence:-.4};
  assert.deepEqual(fitEditorPanels(1404, 836, invalid), fitEditorPanels(1404, 836));
  const {min, sizes} = fitEditorPanels(1404, 836, {library:.01, inspector:.01, sequence:.01});
  assert.deepEqual(sizes, min);
});
