/* Boundary settings follow adjacent clip IDs in playback order. */
const effectLabels = {cut:'直接切换', fade:'短叠化', slideleft:'快速划入', fadeblack:'淡黑', wipeleft:'横向擦除'};
let manualTransitions = new Map();
const pairKey = (left, right) => JSON.stringify([left, right]);

function restoreTransitions() {
  manualTransitions = new Map((project.transitions || []).filter(r => r.override)
    .map(r => [pairKey(r.left, r.right), r.override]));
}
function editedClipDuration(clip) {
  const plan = clip.catch_highlight ? catchSpeedPlan(clip) : clip.speed_plan;
  const length = plan?.length
    ? plan.reduce((sum, section) => sum + (section.end - section.start) / section.speed, 0)
    : clip.end - clip.start;
  return length / (clip.speed ?? 1);
}
function transitionRows(items = clips) {
  return items.slice(1).map((right, i) => {
    const left = items[i], cross = left.source_id !== right.source_id;
    const gap = cross ? 2 : Math.abs(right.start - left.end);
    const motion = project.sources ? project.transition_motion?.[left.source_id] : project.transition_motion;
    const nextMotion = cross ? project.transition_motion?.[right.source_id] : motion;
    const samples = [motion?.[Math.ceil(left.end*2)-1], nextMotion?.[Math.floor(right.start*2)]].filter(Number.isFinite);
    let recommended = 'cut';
    if ((cross || Array.isArray(motion)) && gap > 1) {
      if (gap >= 20) recommended = 'fadeblack';
      else if (samples.length) recommended = samples.reduce((a,b) => a+b, 0)/samples.length >= 12 ? 'slideleft' : 'fade';
    }
    const override = manualTransitions.get(pairKey(left.id, right.id)) || null;
    const frames = Math.floor(30 * Math.min(0.3, editedClipDuration(left) / 2, editedClipDuration(right) / 2) + 1e-8);
    const effective = override || recommended;
    const duration = effective !== 'cut' && frames >= 2 ? frames/30 : 0;
    return {left:left.id, right:right.id, override, recommended, duration, effective:duration ? effective : 'cut'};
  });
}
function manualSelections() {
  return transitionRows().filter(r => r.override).map(({left,right,override}) => ({left,right,override}));
}
function refreshTransitions(rebuild = false) {
  const rows = transitionRows();
  const existing = new Set(rows.map(r => pairKey(r.left,r.right)));
  for (const key of manualTransitions.keys()) if (!existing.has(key)) manualTransitions.delete(key);
  const valid = clips.every(c => validRange(c.start,c.end,c) && (c.speed??1)>=0.5 && (c.speed??1)<=2);
  const seconds = clips.reduce((total, clip) => total + editedClipDuration(clip), 0)
    - rows.reduce((total, row) => total + row.duration, 0);
  $('total').textContent = valid ? `预计 ${seconds.toFixed(1)} 秒` : '请检查片段时间和速度';
  const cards = $('clips').querySelectorAll('.clip');
  rows.forEach((r,i) => {
    let label = cards[i].nextElementSibling;
    if (rebuild) {
      label = document.createElement('label');
      label.className = 'transition-control';
      label.innerHTML = `<span class="transition-caption"><i aria-hidden="true" class="transition-symbol"></i><span><strong>片段转场</strong><span class="transition-pair">片段 ${i+1} → ${i+2}</span></span></span><select aria-label="片段 ${i+1} 至 ${i+2} 的转场"></select><small></small>`;
      cards[i].after(label);
      label.querySelector('select').addEventListener('change', event => {
        const key = pairKey(r.left, r.right);
        if (event.target.value) manualTransitions.set(key,event.target.value);
        else manualTransitions.delete(key);
        dirty = true; refreshTransitions(); status();
      });
    }
    const select = label.querySelector('select');
    if (select.dataset.recommended !== r.recommended) {
      const options = [new Option(effectLabels[r.recommended] + '（自动）', '')];
      for (const [effect, name] of Object.entries(effectLabels)) {
        if (effect !== r.recommended) options.push(new Option(name, effect));
      }
      select.replaceChildren(...options);
      select.dataset.recommended = r.recommended;
    }
    if (r.override === r.recommended) manualTransitions.delete(pairKey(r.left, r.right));
    select.value = manualTransitions.get(pairKey(r.left, r.right)) || '';
    select.disabled = busy;
    label.querySelector('small').textContent = valid ? (r.duration ? `交叠 ${r.duration.toFixed(2)} 秒` :
      (r.override || r.recommended) !== 'cut' ? '片段较短，直接切换' : '无交叠') : '等待有效时间';
  });
}
