// Workbench adapter. Keep the existing form controls as the single edit surface.
(() => {
  const {spans,trim,moveClip,evidence} = EditorModel;
  const all = selector => [...document.querySelectorAll(selector)];
  const number = i => String(i + 1).padStart(2,'0');
  const transport = window.mixTransport;
  const rail = $('rail'), scroll = $('rail-scroll'), ruler = $('ruler');
  const body = document.querySelector('.tool-body');
  let selected, currentProject = null, view, tool, position = 0, total = 0, ranges = [], gesture;
  let playing = false, lastRail, lastLibrary, plan = [];
  const manual = new Set();
  const index = () => clips.findIndex(c => c.id === selected);
  const pct = seconds => (total ? seconds / total * 100 : 0) + '%';

  function preview(name) {
    if (name !== 'source' && tool === 'mark') inspect('shot');
    if (view === name) return;
    if (view === 'mix') transport.pause();
    if (view === 'source') {
      previewRequest++;
      $('video').pause();
      if ($('catch-focus').getAttribute('aria-pressed') === 'true') $('catch-focus').click();
    }
    if (view === 'output') $('result').pause();
    view = name;
    $('source-name').hidden = name !== 'source';
    updateMessages();
    for (const b of all('[data-view]')) {
      const on = b.dataset.view === name;
      b.setAttribute('aria-pressed',on);
      $(b.dataset.view+'-view').hidden = !on;
    }
  }

  function inspect(name) {
    if (tool === 'music' && name !== tool) $('music-preview').pause();
    if (tool === 'mark' && name !== tool && $('catch-focus').getAttribute('aria-pressed') === 'true') $('catch-focus').click();
    tool = name;
    for (const b of all('[data-tool]')) {
      const on = b.dataset.tool === name;
      b.setAttribute('aria-pressed',on);
      $(b.dataset.tool+'-tool').hidden = !on;
    }
    body.scrollTop = 0;
    if (name === 'mark') preview('source');
  }

  function origin(c) {
    return evidence(c) || (manual.has(c.id) ? '本次手动标记' : '');
  }

  function highlight() {
    const i = index(), c = clips[i];
    all('.clip').forEach((el,j) => {
      el.hidden = j !== i;
      if (el.nextElementSibling?.matches('.transition-control')) el.nextElementSibling.hidden = j !== i;
      for (const [action,label] of [['up','前移'],['down','后移']]) {
        const button = el.querySelector('[data-action='+action+']');
        if (button.textContent !== label) button.textContent = label;
      }
      if (clips[j+1]?.speed_plan?.length) el.querySelector('[data-action=merge]').disabled = true;
      if (clips[j]?.speed_plan?.length) {
        for (const field of el.querySelectorAll('[data-key=start],[data-key=end]')) field.disabled = true;
      }
    });
    for (const b of all('[data-shot]')) b.setAttribute('aria-pressed', Number(b.dataset.shot) === i);
    $('shot-title').textContent = c ? '片段属性' : '尚未选中片段';
    $('reason').textContent = c ? [origin(c), c.speed_plan?.length ? '分段变速中，恢复整段速度后可裁剪。' : ''].filter(Boolean).join(' · ')
      : '导入视频后可在这里调整片段，也可切到「标记」手动添加。';
    if (!c) $('clips').replaceChildren();
  }

  function sourceAt(c) {
    if (!c || busy) return;
    if (project.sources && activeSource !== c.source_id) switchSource(c.source_id);
    const video = $('video');
    previewEnd = null;
    video.pause();
    video.playbackRate = 1;
    if (validRange(c.start,c.end,c)) video.currentTime = c.start;
    library();
  }

  function choose(i, join = false) {
    if (!clips[i] || busy) return;
    selected = clips[i].id;
    inspect('shot');
    highlight();
    if (ranges[i]) {
      preview('mix');
      const x = rail.offsetWidth * ranges[i][0] / total;
      if (x < scroll.scrollLeft || x >= scroll.scrollLeft + scroll.clientWidth) scroll.scrollLeft = x;
      transport.seek(join ? Math.max(ranges[i][0],ranges[i][1]-0.5) : ranges[i][0]);
    }
    if (join) {
      const menu = document.querySelector('.transition-control:not([hidden]) select');
      menu?.focus({preventScroll:true});
      if (menu) menu.scrollIntoView({block:'nearest'});
    }
  }

  for (const b of all('[data-tool]')) b.onclick = () => {
    if (b.dataset.tool === 'mark' && view !== 'source') sourceAt(clips[index()]);
    inspect(b.dataset.tool);
  };
  for (const b of all('[data-view]')) b.onclick = () => {
    const name = b.dataset.view;
    if (name === 'source' && view !== name) sourceAt(clips[index()]);
    preview(name);
    if (name === 'mix' && !playing) transport.seek(position);
    if (name === 'output') inspect('download');
  };
  $('toggle-assets').onclick = () => {
    const open = document.querySelector('.library').classList.toggle('expanded');
    $('toggle-assets').setAttribute('aria-expanded',open);
    $('toggle-assets').textContent = open ? '收起' : '展开';
  };
  $('upload-label').onkeydown = e => {
    if (['Enter',' '].includes(e.key)) { e.preventDefault(); $('file').click(); }
  };
  $('sources').addEventListener('change', () => { preview('source'); library(); });
  $('clips').addEventListener('click', e => {
    if (['preview','tail'].includes(e.target.dataset.action)) {
      preview('source');
      library();
    }
  });
  for (const id of ['add','catch-add']) {
    let previousLength;
    $(id).addEventListener('click', () => { previousLength = clips.length; },true);
    $(id).addEventListener('click', () => {
      if (clips.length <= previousLength) return;
      selected = clips.at(-1).id;
      manual.add(selected);
      refresh();
      choose(clips.length-1);
      scroll.scrollLeft = scroll.scrollWidth;
    });
  }
  $('soundtrack').onclick = () => inspect('music');
  $('play-sequence').onclick = () => { preview('mix'); $('mix-play').click(); };
  $('mix-video').onclick = () => $('mix-play').click();

  function assetThumb(i) {
    const shot = clips.findIndex(c => !project.sources || c.source_id === project.sources[i]?.source_id);
    const frame = document.querySelector('.shot[data-shot="'+shot+'"] img');
    const button = document.querySelector('[data-asset="'+i+'"]');
    if (frame && button && !button.querySelector('img')) button.prepend(frame.cloneNode());
  }

  function library() {
    const sources = project?.sources ?? (project ? [project] : []);
    const key = JSON.stringify([project?.id,activeSource,busy,sources.map(s=>[s.source_id,s.status]),clips.map(c=>[c.id,c.title,c.source_id,origin(c)])]);
    if (lastLibrary === key) return;
    lastLibrary = key;
    $('asset-list').innerHTML = sources.map((s,i) => {
      const label = {failed:'分析失败',pending:'待分析',ready:'已分析'}[s.status] || '原片';
      const count = clips.filter(c => !project.sources || c.source_id === s.source_id).length;
      return `<button data-asset="${i}" aria-pressed="${s===sourceOf()}" ${busy?'disabled':''}>
        <span title="${escapeHtml(s.name)}">${number(i)}　${escapeHtml(s.name)}</span><small>${label} · ${time(s.duration)} · ${count} 段</small></button>`;
    }).join('');
    sources.forEach((_,i) => assetThumb(i));
    for (const b of all('[data-asset]')) b.onclick = () => {
      preview('source');
      if (project.sources) switchSource(sources[b.dataset.asset].source_id);
      library();
    };
    $('selection-info').textContent = clips.length ? '入选 '+clips.length+' 段' : '';
    $('picks').innerHTML = clips.map((c,i) => `<button data-shot="${i}" ${busy?'disabled':''}>
      <b>${number(i)}</b><span>${escapeHtml(c.title || '未命名片段')}<small>${escapeHtml(origin(c) || '查看原片范围')}</small></span></button>`).join('');
  }

  function clock() {
    $('needle').style.left = pct(position);
    ruler.setAttribute('aria-valuenow', position.toFixed(2));
    $('cursor').textContent = time(position);
    if (playing && total) {
      const x = rail.offsetWidth * position / total;
      if (x > scroll.scrollLeft + scroll.clientWidth || x < scroll.scrollLeft) scroll.scrollLeft = Math.max(0,x-32);
    }
  }
  $('mix-position').addEventListener('mixclock', e => {
    position = e.detail.position;
    playing = e.detail.active;
    $('play-sequence').setAttribute('aria-label',playing?'暂停混剪':'播放混剪');
    $('play-sequence').querySelector('path').setAttribute('d', playing?'M5 4H10V20H5ZM14 4H19V20H14Z':'M6 3L21 12L6 21Z');
    clock();
  });

  function scale() {
    const width = Math.max(scroll.clientWidth, Math.min(24000,total*12)) * Number($('zoom').value);
    rail.style.width = width+'px';
    const span = total || 30;
    const step = [0.1,0.2,0.5,1,2,5,10,15,30,60,120,300,600,1200,3600].find(t=>t*width/span>=76) || span;
    const ticks = [];
    for (let i=0; i*step<span && i*step*width/span<width-54; i++) {
      const t = i*step;
      ticks.push(`<span style="left:${t/span*100}%">${step<1?time(t):time(t).slice(0,-2)}</span>`);
    }
    ruler.innerHTML = ticks.join('');
    ruler.style.setProperty('--step',step*width/span/5+'px');
    clock();
  }
  new ResizeObserver(scale).observe(scroll);
  $('zoom').oninput = () => {
    scale();
    if (total) scroll.scrollLeft = rail.offsetWidth * position / total - scroll.clientWidth/2;
  };

  function sequence() {
    const mix = readMix(), rows = project ? transitionRows() : [];
    const track = musicTracks.find(m=>m.id===mix.music_id);
    $('soundtrack').classList.toggle('filled',!!track);
    const key = JSON.stringify([project?.id,clips,rows]);
    if (lastRail !== key) {
      lastRail = key;
      drawShots(rows);
    }
    $('soundtrack').textContent = track ? `${track.name}　·　起点 ${mix.start}s　·　淡入 ${mix.fade_in}s / 淡出 ${mix.fade_out}s${mix.start+total>track.duration?'　·　循环':''}` : '＋ 选择背景音乐';
  }

  function drawShots(rows) {
    ranges = [];
    try {
      if (clips.every(c => validRange(c.start,c.end,c))) {
        plan = transport.plan();
        ranges = spans(plan);
      }
    } catch { /* Keep the numeric fields available for repairing invalid edits. */ }
    total = ranges.at(-1)?.[1] || 0;
    ruler.setAttribute('aria-valuemax',total.toFixed(2));
    $('needle').hidden = !total;
    $('zoom').disabled = !total;
    if (!total) $('zoom').value = 1;
    scale();
    $('shots').innerHTML = ranges.map(([start,end],i) => {
      const c = clips[i], label = c.title || '未命名片段';
      const speed = c.catch_highlight ? '推进慢放' : c.speed_plan?.length ? '分段变速' : (c.speed||1)+'×';
      const source = project.sources ? '原片 '+number(project.sources.indexOf(sourceOf(c))) : '原片';
      const info = `${source} · ${(end-start).toFixed(1)}s · ${speed}`;
      const grip = side => c.catch_highlight || c.speed_plan?.length ? '' : `<i data-edge="${side}"></i>`;
      const join = rows[i] ? `<button class="join" data-effect="${rows[i].effective}" data-join="${i}" style="left:${pct(end)}" title="转场 · ${effectLabels[rows[i].effective]}" aria-label="设置片段 ${i+1} 的转场"><svg viewBox="0 0 24 24"><path d="M3 5L21 19V5L3 19Z"/></svg></button>` : '';
      return `<button class="shot" data-shot="${i}" style="left:${pct(start)};width:${pct(end-start)}" title="${escapeHtml(label)} · ${info}">
        <span class="frames"></span><span class="caption"><b>${number(i)}</b> ${escapeHtml(label)}　${info}</span>
        ${grip('start')}${grip('end')}</button>${join}`;
    }).join('') || (clips.length ? '请检查片段的起止时间和速度' : '导入视频后，选中的回合会按成片顺序排列在这里');
    filmstrip();
  }

  // Decode only visible strips, one seek at a time. Keep a bounded local cache.
  const cache = new Map();
  const sampler = document.createElement('video');
  sampler.muted = true;
  sampler.playsInline = true;
  let sampling = false;
  function capture(url,at) {
    return new Promise(resolve => {
      const done = image => {
        clearTimeout(timer);
        sampler.onloadedmetadata = sampler.onseeked = sampler.onerror = null;
        resolve(image);
      };
      const timer = setTimeout(()=>done(null),4000);
      sampler.onerror = () => done(null);
      sampler.onseeked = () => {
        const canvas = document.createElement('canvas');
        canvas.width = 144;
        canvas.height = 81;
        try {
          canvas.getContext('2d').drawImage(sampler,0,0,144,81);
          done(canvas.toDataURL('image/jpeg',0.7));
        } catch { done(null); }
      };
      const seek = () => { sampler.currentTime = at; };
      if (sampler.getAttribute('src') === url && sampler.readyState >= 1) seek();
      else { sampler.onloadedmetadata = seek; sampler.src = url; }
    });
  }
  async function filmstrip() {
    if (sampling) return;
    sampling = true;
    try {
      for (;;) {
        const slots = all('.frames:not([data-ready])').filter(el => {
          const box = el.getBoundingClientRect();
          return box.right > 0 && box.left < innerWidth;
        });
        if (!slots.length) break;
        const slot = slots[0], c = clips[slot.parentNode.dataset.shot];
        if (!c) break;
        const url = sourceUrl(c);
        const count = Math.min(20,Math.max(1,Math.round(slot.clientWidth/100)));
        for (let i=0; i<count && slot.isConnected; i++) {
          const [start,end] = ranges[slot.parentNode.dataset.shot];
          const at = transport.locate(plan, start + (end-start)*(i+0.5)/count).source;
          const key = url+'@'+at.toFixed(2);
          if (!cache.has(key)) {
            cache.set(key,await capture(url,at));
            if (cache.size > 240) cache.delete(cache.keys().next().value);
          }
          if (cache.get(key)) {
            const image = new Image();
            image.alt = '';
            image.src = cache.get(key);
            slot.append(image);
            if (!i) assetThumb(project.sources ? project.sources.indexOf(sourceOf(c)) : 0);
          }
        }
        slot.dataset.ready = 'true';
      }
    } finally { sampling = false; }
  }
  scroll.addEventListener('scroll',filmstrip);

  const seconds = x => Math.min(total, Math.max(0,(x-rail.getBoundingClientRect().left)/rail.offsetWidth*total));
  function scrub(x) {
    preview('mix');
    transport.seek(seconds(x));
  }
  ruler.onkeydown = e => {
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
    e.preventDefault();
    preview('mix');
    transport.seek(e.key === 'Home' ? 0 : e.key === 'End' ? total : position + (e.key === 'ArrowLeft' ? -1 : 1));
  };
  rail.onpointerdown = e => {
    if (!total || busy || e.button!==0 || !e.isPrimary) return;
    const shot = e.target.closest('.shot');
    if (!shot && !e.target.closest('#ruler,#needle')) return;
    const i = shot ? Number(shot.dataset.shot) : -1;
    gesture = {shot,i,edge:e.target.dataset.edge,x:e.clientX,to:i,project,clip:clips[i]};
    e.target.setPointerCapture(e.pointerId);
    if (!shot) scrub(e.clientX);
  };
  rail.onpointermove = e => {
    const g = gesture;
    if (!g || !e.isPrimary) return;
    if (!g.shot) return scrub(e.clientX);
    const dx = e.clientX-g.x;
    if (!g.drag && Math.abs(dx)<5) return;
    g.drag = true;
    if (g.edge) {
      g.value = trim(g.clip,g.edge,dx*total/rail.offsetWidth,sourceOf(g.clip).duration);
      const delta = (g.value-g.clip[g.edge])/(g.clip.speed||1);
      const [start,end] = ranges[g.i];
      if (g.edge==='start') g.shot.style.left = pct(start+delta);
      g.shot.style.width = pct(Math.max(0,end-start+(g.edge==='start'?-delta:delta)));
      g.shot.querySelector('.caption').textContent = '原片 '+time(g.value);
    } else {
      g.shot.style.transform = 'translateX('+dx+'px)';
      g.shot.classList.add('moving');
      const t = seconds(e.clientX);
      const i = ranges.findIndex(([,end])=>t<end);
      g.to = i < 0 ? ranges.length-1 : i;
      all('.shot').forEach((el,j)=>el.classList.toggle('target',j===g.to && g.i!==j));
    }
  };
  function finish(e) {
    if (!gesture || !e.isPrimary) return;
    const g = gesture;
    gesture = null;
    if (!g.drag) return;
    lastRail = null;
    const changed = g.edge ? g.value !== null && g.value !== g.clip[g.edge] : g.i !== g.to;
    if (changed && e.type==='pointerup' && !busy && project===g.project && clips[g.i]===g.clip) {
      selected = g.clip.id;
      if (g.edge && g.value!==null) g.clip[g.edge] = g.value;
      else if (g.i!==g.to) clips = moveClip(clips,g.i,g.to);
      dirty = true;
      render();
      refresh();
      choose(index());
      return;
    }
    refresh();
  }
  rail.onpointerup = rail.onpointercancel = finish;
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-shot],[data-join]');
    if (b) choose(Number(b.dataset.shot ?? b.dataset.join), b.hasAttribute('data-join'));
  });

  function updateMessages() {
    $('job').hidden = view === 'output' || (dirty && !busy) ||
      (clips.length > 0 && $('job').textContent.includes('手动标记片段'));
    $('batch-progress').hidden = !uploadErrors.length && !busy && (
      dirty || $('batch-progress').textContent === $('job').textContent
    );
  }

  function refresh() {
    if (currentProject !== project?.id) {
      currentProject = project?.id;
      selected = null;
      manual.clear();
      preview('source');
      inspect('shot');
      scroll.scrollLeft = 0;
    }
    if (index()<0) selected = clips[0]?.id;
    if (!$('layout-loader').hidden) preview('source');
    const output = !$('result').hidden;
    document.querySelector('[data-view=output]').disabled = !output || busy;
    document.querySelector('[data-view=mix]').disabled = !clips.length || busy;
    $('download-hint').hidden = output;
    updateMessages();
    $('upload-label').setAttribute('aria-disabled', $('file').disabled);
    if ((!clips.length && view==='mix') || (!output && view==='output')) preview('source');
    library();
    sequence();
    highlight();
    $('play-sequence').disabled = !total || busy;
  }
  // status() updates the save control on every edit, including async project loads.
  new MutationObserver(refresh).observe($('save'),{attributes:true,attributeFilter:['disabled']});
  new MutationObserver(refresh).observe($('layout-loader'),{attributes:true,attributeFilter:['hidden']});
  new MutationObserver(refresh).observe($('batch-progress'),{childList:true});
  new MutationObserver(refresh).observe($('result'),{attributes:true,attributeFilter:['hidden','src']});
  refresh();
})();
