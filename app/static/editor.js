// Workbench adapter. Keep the existing form controls as the single edit surface.
(() => {
  const {spans,trim,resizeRamp,moveClip,evidence} = EditorModel;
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

  const sidebar = document.querySelector('.library');
  const sourceNumber = c => number(project.sources ? project.sources.indexOf(sourceOf(c)) : 0);
  const rangeLabel = c => validRange(c.start,c.end,c) ? time(c.start)+' – '+time(c.end) : '请修正起止时间';
  function showAssets(open) {
    document.querySelector('.library-tabs').hidden = !project;
    $('asset-panel').hidden = !open;
    $('asset-guide').hidden = !project;
    $('picked-panel').hidden = open;
    $('show-assets').setAttribute('aria-pressed',open);
    $('show-picks').setAttribute('aria-pressed',!open);
    sidebar.scrollTop = 0;
  }
  $('show-picks').onclick = () => showAssets(false);
  $('show-assets').onclick = $('more-assets').onclick = () => showAssets(true);
  function collapseLibrary() {
    if (sidebar.classList.contains('expanded')) $('toggle-assets').click();
  }

  // The server already returns the cut list in export order. Never reconstruct
  // it from the encoded MP4 or re-sort clips from different recordings.
  function loadCut(job) {
    refresh();
    if (job && job.status !== 'completed') {
      showAssets(true);
      if (!clips.length && sourceOf()) inspect('mark');
      return;
    }
    showAssets(!clips.length);
    if (!clips.length) {
      if (sourceOf()) inspect('mark');
      return;
    }
    collapseLibrary();
    $('zoom').value = 1;
    scale();
    scroll.scrollLeft = 0;
    choose(0);
    if (job) {
      const summary = 'AI 初剪完成 · '+clips.length+' 段已按成片顺序加入导轨，可直接调整';
      $('job').textContent = summary;
      batchProgress(summary+(job.over_target ? ' · 保留完整回合后超过目标时长' : ''));
      updateMessages();
    }
  }
  document.addEventListener('editor:loaded', event => loadCut(event.detail));

  function addSources(ids, at = clips.length) {
    if (busy || !project || !ids.length) return;
    if (clips.length + ids.length > 100) return notice('导轨最多支持 100 个片段',true);
    const additions = ids.map(id => {
      const source = sourceOf({source_id:id});
      return {
        id:crypto.randomUUID(),source_id:id ?? undefined,start:0,end:source.duration,
        title:source.name.slice(0,200),notes:'手动添加原片'
      };
    });
    clips.splice(at,0,...additions);
    additions.forEach(c => manual.add(c.id));
    dirty = true;
    render();
    refresh();
    collapseLibrary();
    showAssets(false);
    choose(at);
    notice('已添加 '+additions.length+' 段，拖动两端可裁剪');
  }
  $('insert-file').onclick = () => $('insert-files').click();
  $('insert-files').onchange = event => {
    const files = Array.from(event.target.files);
    event.target.value = '';
    importBatch(files,true,addSources);
  };

  let draggedSource;
  function insertionIndex(x) {
    const t = seconds(x);
    const at = ranges.findIndex(([a,b]) => t < (a+b)/2);
    return at < 0 ? clips.length : at;
  }
  const shots = $('shots');
  shots.ondragover = e => {
    if (draggedSource === undefined || busy) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const at = insertionIndex(e.clientX);
    shots.style.setProperty('--insert',pct(ranges[at]?.[0] ?? total));
    shots.classList.add('inserting');
  };
  shots.ondragleave = e => { if (!shots.contains(e.relatedTarget)) shots.classList.remove('inserting'); };
  shots.ondrop = e => {
    if (draggedSource === undefined) return;
    e.preventDefault();
    shots.classList.remove('inserting');
    addSources([draggedSource],insertionIndex(e.clientX));
    draggedSource = undefined;
  };

  // Keep a stable ramp during a numeric edit, including intermediate blank values.
  const originalRamps = new WeakMap();
  $('clips').addEventListener('input', e => {
    const field = e.target, key = field.dataset.key;
    if (!['start','end'].includes(key)) return;
    const c = clips[field.closest('.clip').dataset.index];
    if (!c.speed_plan?.length) return;
    const start = key === 'start' ? field.valueAsNumber : c.start;
    const end = key === 'end' ? field.valueAsNumber : c.end;
    if (!validRange(start,end,c)) return;
    if (!originalRamps.has(c)) originalRamps.set(c,c.speed_plan);
    c.speed_plan = resizeRamp(originalRamps.get(c),start,end);
  },true);

  function origin(c) {
    if (c.catch_highlight) return evidence(c);
    if (manual.has(c.id) || c.notes === '手动添加原片') return '手动添加';
    const basis = evidence(c);
    return basis && !basis.startsWith('片尾') ? 'AI 初剪 · '+basis : basis;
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
    });
    for (const b of all('[data-shot]')) b.setAttribute('aria-pressed', Number(b.dataset.shot) === i);
    $('shot-title').textContent = c ? '片段属性' : '尚未选中片段';
    $('reason').textContent = c ? [origin(c), c.speed_plan?.length ? '裁剪后保留选区内的变速。' : ''].filter(Boolean).join(' · ')
      : '导入视频后可在这里调整片段，也可切到「补选」手动添加。';
    if (!c && $('clips').childElementCount) $('clips').replaceChildren();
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
    collapseLibrary();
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
      showAssets(false);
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
    if (frame && button && !button.querySelector('img')) {
      const thumb = frame.cloneNode();
      thumb.draggable = false;
      button.prepend(thumb);
    }
  }

  function library() {
    const sources = project?.sources ?? (project ? [project] : []);
    const key = JSON.stringify([project?.id,activeSource,busy,sources.map(s=>[s.source_id,s.status]),clips.map(c=>[c.id,c.title,c.source_id,c.start,c.end,origin(c)])]);
    if (lastLibrary === key) return;
    lastLibrary = key;
    $('asset-list').innerHTML = sources.map((s,i) => {
      const label = {failed:'分析失败',pending:'未分析',ready:'已分析'}[s.status] || '原片';
      const count = clips.filter(c => !project.sources || c.source_id === s.source_id).length;
      return `<div class="asset-row">
        <button data-asset="${i}" draggable="${!busy}" aria-pressed="${s===sourceOf()}" ${busy?'disabled':''}>
          <span title="${escapeHtml(s.name)}">${number(i)}　${escapeHtml(s.name)}</span>
          <small>${label} · ${time(s.duration)} · ${count} 段</small>
        </button>
        <button data-insert="${i}" aria-label="原片 ${i+1} 整段加入导轨" title="整段加入导轨" ${busy?'disabled':''}>＋</button>
      </div>`;
    }).join('');
    sources.forEach((s,i) => {
      assetThumb(i);
      const button = document.querySelector('[data-asset="'+i+'"]');
      button.onclick = () => {
        if (project.sources) switchSource(s.source_id);
        inspect('mark');
        collapseLibrary();
        library();
      };
      button.ondragstart = e => {
        draggedSource = s.source_id ?? null;
        e.dataTransfer.effectAllowed = 'copy';
        e.dataTransfer.setData('text/plain',s.name);
      };
      button.ondragend = () => {
        draggedSource = undefined;
        shots.classList.remove('inserting');
      };
      document.querySelector('[data-insert="'+i+'"]').onclick = () => addSources([s.source_id]);
    });
    $('selection-info').textContent = clips.length;
    $('pick-description').textContent = clips.length
      ? '按成片顺序排列 · 下方时间为原片起止位置'
      : '暂无入选片段，可从全部原片中手动补选。';
    $('picks').innerHTML = clips.map((c,i) => {
      const name = sourceOf(c)?.name ?? '';
      return `<button data-shot="${i}" title="${escapeHtml(name)} · ${rangeLabel(c)}" ${busy?'disabled':''}>
        <b>${number(i)}</b><span>${escapeHtml(c.title || '未命名片段')}
        <small>原片 ${sourceNumber(c)} · ${rangeLabel(c)}</small>
        <small>${escapeHtml(origin(c))}</small></span></button>`;
    }).join('');
    clips.forEach((_,i)=>pickThumb(i));
  }

  function pickThumb(i) {
    const frame = document.querySelector('.shot[data-shot="'+i+'"] img');
    const button = document.querySelector('#picks [data-shot="'+i+'"]');
    if (button && frame) {
      const thumb = button.querySelector('img');
      if (thumb) thumb.src = frame.src;
      else button.querySelector('b').append(frame.cloneNode());
    }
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
    const width = Math.max(scroll.clientWidth, Math.min(total*12,ranges.length*104)) * Number($('zoom').value);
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
      const source = '原片 '+sourceNumber(c);
      const info = `${source} · ${rangeLabel(c)} · ${(end-start).toFixed(1)}s · ${speed}`;
      const grip = side => c.catch_highlight ? '' : `<i data-edge="${side}"></i>`;
      const join = rows[i] ? `<button class="join" data-effect="${rows[i].effective}" data-join="${i}" style="left:${pct(end)}" title="转场 · ${effectLabels[rows[i].effective]}" aria-label="设置片段 ${i+1} 的转场"><svg viewBox="0 0 24 24"><path d="M3 5L21 19V5L3 19Z"/></svg></button>` : '';
      return `<button class="shot" data-shot="${i}" style="left:${pct(start)};width:${pct(end-start)}" title="${escapeHtml(label)} · ${info}">
        <span class="frames"></span><span class="caption"><b>${number(i)}</b> ${info}　${escapeHtml(label)}</span>
        ${grip('start')}${grip('end')}</button>${join}`;
    }).join('') || (clips.length ? '请检查片段的起止时间和速度' : project ? '暂无入选片段 · 可拖入原片或点击「添加视频」' : '导入视频后，AI 初剪片段将按成片顺序排在这里');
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
      const timer = setTimeout(()=>done(null),12000);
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
            const frame = await capture(url,at);
            if (frame) cache.set(key,frame);
            if (cache.size > 240) cache.delete(cache.keys().next().value);
          }
          if (cache.get(key)) {
            const image = new Image();
            image.alt = '';
            image.src = cache.get(key);
            slot.append(image);
            if (slot.childElementCount === 1 && slot.isConnected) {
              pickThumb(slot.parentNode.dataset.shot);
              assetThumb(project.sources ? project.sources.indexOf(sourceOf(c)) : 0);
            }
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
      const candidate = {...g.clip,[g.edge]:g.value};
      if (g.clip.speed_plan?.length) {
        const base = originalRamps.get(g.clip) || g.clip.speed_plan;
        g.ramp = resizeRamp(base,candidate.start,candidate.end);
        candidate.speed_plan = g.ramp;
      }
      const change = editedClipDuration(candidate)-editedClipDuration(g.clip);
      const delta = g.edge === 'start' ? -change : change;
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
      if (g.edge && g.value!==null) {
        if (g.ramp) {
          if (!originalRamps.has(g.clip)) originalRamps.set(g.clip,g.clip.speed_plan);
          g.clip.speed_plan = g.ramp;
        }
        g.clip[g.edge] = g.value;
      }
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
      showAssets(!clips.length);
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
    $('insert-file').disabled = !project || busy || clips.length >= 100;
  }
  // The save button can stay enabled over many edits. Listen for the actual
  // state update, including reorder, delete, numeric edits and transitions.
  document.addEventListener('editor:change', refresh);
  $('clips').addEventListener('change', event => {
    const i = index();
    if (view === 'mix' && ranges[i] && event.target.matches('[data-key=start],[data-key=end],[data-key=speed]')) {
      transport.seek(event.target.dataset.key === 'end' ? Math.max(ranges[i][0],ranges[i][1]-0.1) : ranges[i][0]);
    }
  });
  new MutationObserver(refresh).observe($('layout-loader'),{attributes:true,attributeFilter:['hidden']});
  new MutationObserver(refresh).observe($('batch-progress'),{childList:true});
  new MutationObserver(refresh).observe($('result'),{attributes:true,attributeFilter:['hidden','src']});
  if (project && !busy) loadCut();
  else refresh();
})();
