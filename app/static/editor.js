// Workbench adapter. Keep the existing form controls as the single edit surface.
(() => {
  const {spans,trim,resizeRamp,moveClip,evidence} = EditorModel;
  const all = selector => [...document.querySelectorAll(selector)];
  const number = i => String(i + 1).padStart(2,'0');
  const transport = window.mixTransport;
  const rail = $('rail'), scroll = $('rail-scroll'), ruler = $('ruler');
  const body = document.querySelector('.tool-body');
  let selected, currentProject = null, view, tool, position = 0, total = 0, ranges = [], gesture;
  let joining=false;
  let playing = false, lastRail, lastLibrary, plan = [];
  const manual = new Set();
  const index = () => clips.findIndex(c => c.id === selected);
  let axis=EditorModel.sourceAxis([],[]), mark=null;
  const pct = seconds => (axis.duration ? seconds / axis.duration * 100 : 0) + '%';
  const sources=()=>project?.sources ?? (project?[project]:[]);
  const sourceTime=()=>axis.offset(sourceOf()??{}) + $('video').currentTime;
  const pointer=()=>{
    if(view==='output') return projectTime($('result').currentTime);
    if(view!=='mix'||!plan.length) return sourceTime();
    return projectTime(position);
  };
  function projectTime(t){
    const at=transport.locate(plan,t);
    return at ? axis.offset(plan[at.index])+at.source : 0;
  }
  function clipAt(t){
    const hits=b=>b && t>=b.start && t<b.end;
    return hits(axis.blocks[index()])?index():axis.blocks.findIndex(hits);
  }

  function preview(name) {
    if (name !== 'source' && tool === 'mark') inspect('shot');
    if (view==='mix' && transport.auditioning && !busy) transport.seek(position);
    if (view === name) return;
    if (view === 'mix') transport.pause();
    if (view === 'source') {
      previewRequest++;
      $('video').pause();
      if ($('catch-focus').getAttribute('aria-pressed') === 'true') $('catch-focus').click();
    }
    if (view === 'output') $('result').pause();
    view = name;
    clock();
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
    $('presets').hidden=true;
    for(const id of ['show-music','show-speed','show-cuts']) $(id).setAttribute('aria-pressed',false);
    $('audio-panel').hidden=true;
    $('show-audio').setAttribute('aria-pressed',false);
    $('asset-panel').hidden = !open;
    $('asset-guide').hidden = false;
    $('picked-panel').hidden = open;
    $('show-assets').setAttribute('aria-pressed',open);
    $('show-picks').setAttribute('aria-pressed',!open);
    sidebar.scrollTop = 0;
  }
  $('show-picks').onclick = () => showAssets(false);
  $('show-assets').onclick = $('more-assets').onclick = () => showAssets(true);
  function renderAudio(){
    const own=$('show-audio').getAttribute('aria-pressed')==='true';
    const tracks=own?musicTracks.filter(t=>t.id.startsWith('upload-')):musicTracks;
    $('audio-list').replaceChildren(...tracks.map(track=>{
      const b=document.createElement('button');
      b.textContent=track.name+' · '+time(track.duration);
      b.disabled=!project||busy;
      b.onclick=()=>{
        inspect('music');
        $('music-select').value=track.id;
        $('music-select').dispatchEvent(new Event('change',{bubbles:true}));
      };
      return b;
    }));
    if(!tracks.length)$('audio-list').textContent=own?'导入音频后可试听并设为配乐':'暂无配乐，请在音频页导入';
  };
  $('upload-audio').onclick=()=>$('music-file').click();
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
    showAssets(true);
    if (innerWidth<=960 && !sourceOf() && !sidebar.classList.contains('expanded')) $('toggle-assets').click();
    if (!clips.length) {
      if (sourceOf()) inspect('idea');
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
    showAssets(true);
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
    const at = axis.blocks.findIndex(b => t < (b.start+b.end)/2);
    return at < 0 ? clips.length : at;
  }
  const shots = $('shots');
  $('originals').onclick=e=>{
    const original=e.target.closest('[data-source]');
    if(original&&!e.detail)seekOriginal(axis.tracks[original.dataset.source].start);
  };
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

  function clearLostFocus(c) {
    if (EditorModel.clearLostFocus(c)) originalRamps.delete(c);
  }
  $('replace-source').onchange = e => {
    const i=index(), current=clips[i], next=sourceOf({source_id:e.target.value});
    if (busy || !current || !next || !validRange(current.start,current.end,current)) {
      highlight();
      return;
    }
    const replacement=EditorModel.replaceSource(current,next);
    if (!confirm('从「'+next.name+'」开头取 '+replacement.end.toFixed(2)+' 秒。将清除本段原有的推进、分段变速、标题和备注。确认替换？')) {
      e.target.value=current.source_id;
      return;
    }
    clips[i]=replacement;
    manual.add(replacement.id);
    dirty=true;
    render();
    choose(i);
  };
  $('clip-gain').oninput = e => {
    const c=clips[index()];
    if (!c || busy) return;
    c.gain=e.target.valueAsNumber/100;
    dirty=true;
    status();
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
    if (c.focus_highlight) return '已定位 · 镜头推进';
    if (c.catch_highlight) return evidence(c);
    if (manual.has(c.id) || c.notes === '手动添加原片') return '手动添加';
    const basis = evidence(c);
    return basis && !basis.startsWith('片尾') ? 'AI 初剪 · '+basis : basis;
  }

  function highlight() {
    const i = index(), c = clips[i];
    const select=$('replace-source');
    $('replace-field').hidden=!c || joining || !(project.sources?.length>1);
    $('gain-field').hidden=!c || joining;
    select.disabled=$('clip-gain').disabled=busy;
    if (c && !joining) {
      if (!$('replace-field').hidden) {
        if (select.options.length!==project.sources.length || select.dataset.project!==project.id) {
          select.replaceChildren(...project.sources.map(s=>new Option(sourceLabel(s),s.source_id)));
          select.dataset.project=project.id;
        }
        select.value=c.source_id;
      }
      $('clip-gain').value=Math.round((c.gain??1)*100);
      $('gain-value').textContent=$('clip-gain').value+'%';
    }
    all('.clip').forEach((el,j) => {
      el.hidden = j !== i || joining;
      if (el.nextElementSibling?.matches('.transition-control')) el.nextElementSibling.hidden = j !== i || !joining;
      for (const [action,label] of [['up','前移'],['down','后移']]) {
        const button = el.querySelector('[data-action='+action+']');
        if (button.textContent !== label) button.textContent = label;
      }
      if (clips[j+1]?.speed_plan?.length) el.querySelector('[data-action=merge]').disabled = true;
    });
    for(const el of all('.clip:not([data-folded])')){
      el.dataset.folded='1';
      const more=document.createElement('details');
      more.innerHTML='<summary>备注与更多操作</summary>';
      more.append(...el.querySelectorAll('textarea,.clip-actions'));
      el.append(more);
    }
    if(!$('presets').hidden) describe();
    for (const b of all('[data-shot]')) b.setAttribute('aria-pressed', Number(b.dataset.shot) === i);
    $('shot-title').textContent = joining ? '转场属性' : c ? '片段属性' : '尚未选中片段';
    $('reason').textContent = joining ? '' : c ? [origin(c), c.speed_plan?.length ? '裁剪后保留选区内的变速。' : ''].filter(Boolean).join(' · ')
      : '将素材拖入视频轨，选中片段后可在这里调整。';
    if (!c && $('clips').childElementCount) $('clips').replaceChildren();
  }

  function choose(i, join = false, at = null) {
    if (!clips[i] || busy) return;
    collapseLibrary();
    joining = join;
    selected = clips[i].id;
    inspect('shot');
    highlight();
    if (ranges[i]) {
      preview('mix');
      const x = rail.offsetWidth * axis.blocks[i].start / axis.duration;
      if (x < scroll.scrollLeft || x >= scroll.scrollLeft + scroll.clientWidth) scroll.scrollLeft = x;
      transport.seek(at ?? (join ? Math.max(ranges[i][0],ranges[i][1]-0.5) : ranges[i][0]));
    }
    if (join) {
      const menu = document.querySelector('.transition-control:not([hidden]) select');
      menu?.focus({preventScroll:true});
      if (menu) menu.scrollIntoView({block:'nearest'});
    }
  }

  for (const b of all('[data-tool]')) b.onclick = () => {
    if (b.dataset.tool === 'shot') { joining=false;highlight(); }
    inspect(b.dataset.tool);
  };
  for (const b of all('[data-view]')) b.onclick = () => {
    const name = b.dataset.view;
    const t=pointer(),fromSource=view==='source';
    if (name === 'source') {
      if(view==='mix'&&plan.length)seekOriginal(pointer());
      inspect('mark');
    }
    preview(name);
    if (name === 'mix' && !playing) {
      const i=clipAt(t);
      transport.seek(fromSource&&plan[i]?EditorModel.outputAt(plan,i,t-axis.offset(plan[i])):position);
    }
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
      workflow.syncProject();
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

    });
  }
  $('soundtrack').onclick = () => inspect('music');
  $('draft-indicator').onclick=()=>transport.seek(position);
  $('play-sequence').onclick = () => {
    const t=pointer(),i=clipAt(t);
    if(view==='source'&&plan[i])transport.seek(EditorModel.outputAt(plan,i,t-axis.offset(clips[i])));
    preview('mix');
    $('mix-play').click();
  };
  $('mix-video').onclick = () => $('mix-play').click();

  function thumbnail(img,s,at){
    const params=new URLSearchParams({at_ms:Math.round(at*1000)});
    if(s.source_id) params.set('source_id',s.source_id);
    img.loading='lazy';
    img.src='/api/projects/'+project.id+'/thumbnail?'+params;
  }

  function library() {
    const sources = project?.sources ?? (project ? [project] : []);
    const key = JSON.stringify([project?.id,activeSource,busy,sources.map(s=>[s.source_id,s.status]),clips.map(c=>[c.id,c.title,c.source_id,c.start,c.end,origin(c)])]);
    if (lastLibrary === key) return;
    lastLibrary = key;
    $('asset-list').innerHTML = sources.map((s,i) => {
      const label = time(s.duration);
      const count = clips.filter(c => !project.sources || c.source_id === s.source_id).length;
      return `<div class="asset-row">
        <button data-asset="${i}" draggable="${!busy}" aria-pressed="${s===sourceOf()}" ${busy?'disabled':''}>
          <img alt="" draggable="false"><span title="${escapeHtml(s.name)}">${number(i)}　${escapeHtml(s.name)}</span>
          <small>${label} · 已用 ${count} 次</small>
        </button>
        <button data-insert="${i}" aria-label="原片 ${i+1} 整段加入导轨" title="整段加入导轨" ${busy?'disabled':''}>＋</button>
      </div>`;
    }).join('');
    sources.forEach((s,i) => {

      const button = document.querySelector('[data-asset="'+i+'"]');
      thumbnail(button.querySelector('img'),s,Math.min(s.duration/2,1));
      button.onclick = () => {
        workflow.openSource(s);
        collapseLibrary();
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
  }

  function clock() {
    const t=pointer();
    const i=view==='mix'?transport.locate(plan,position)?.index:clipAt(t);
    const block=axis.blocks[i];
    $('split').disabled=busy||!total||!block||t<=block.start||t>=block.end;
    $('needle').hidden=!axis.duration;
    $('needle').style.left=pct(t);
    ruler.setAttribute('aria-valuenow', t.toFixed(3));
    $('cursor').textContent=time(t);
    if ((playing||!$('video').paused||!$('result').paused) && !transport.auditioning && axis.duration) {
      const x = rail.offsetWidth * t / axis.duration;
      if (x > scroll.scrollLeft + scroll.clientWidth || x < scroll.scrollLeft) scroll.scrollLeft = Math.max(0,x-32);
    }
    if(mark){
      const band=$('marks').querySelector('.manual-mark');
      if(band){
        band.style.left=pct(Math.min(mark.at,t));
        band.style.width=pct(Math.abs(t-mark.at));
      }
    }
  }
  for(const id of ['video','result']){
    $(id).addEventListener('timeupdate',clock);
    $(id).addEventListener('seeking',clock);
  }
  $('mix-position').addEventListener('mixclock', e => {
    $('draft-indicator').hidden=!e.detail.audition;
    if (!e.detail.audition) position = e.detail.position;
    if (playing !== e.detail.active) {
      playing = e.detail.active;
      const label = playing ? '暂停混剪' : '播放混剪';
      const icon = playing ? 'M5 4H10V20H5ZM14 4H19V20H14Z' : 'M6 3L21 12L6 21Z';
      for (const button of e.detail.audition ? [$('mix-play')] : [$('mix-play'), $('play-sequence')]) {
        button.title = label;
        button.setAttribute('aria-label',label);
        button.querySelector('path').setAttribute('d',icon);
      }
    }
    clock();
  });

  function scale() {
    const width = scroll.clientWidth * Number($('zoom').value);
    rail.style.width = width+'px';
    const span = axis.duration || 30;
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
  let zoomTimer;
  $('zoom').oninput = () => {
    clearTimeout(zoomTimer);
    zoomTimer=setTimeout(()=>{
      for(const el of all('.frames')) el.replaceWith(el.cloneNode(false));
      for(const el of all('.frames')) delete el.dataset.ready;
      filmstrip();
    },140);
    scale();
    if (axis.duration) scroll.scrollLeft = rail.offsetWidth * pointer() / axis.duration - scroll.clientWidth/2;
  };

  function sequence() {
    const mix = readMix(), rows = project ? transitionRows() : [];
    const track = musicTracks.find(m=>m.id===mix.music_id);
    $('soundtrack').classList.toggle('filled',!!track);
    const key = JSON.stringify([project?.id,sources().map(s=>[s.source_id,s.duration]),clips,rows],(k,v)=>k==='gain'?undefined:v);
    if (lastRail !== key) {
      lastRail = key;
      drawShots(rows);
    }
    $('soundtrack').textContent = track ? track.name+' · '+Math.round(mix.music_volume*100)+'%' : '＋ 选择背景音乐';
  }

  function drawShots(rows) {
    ranges = []; plan=[];
    axis=EditorModel.sourceAxis(sources(),clips);
    try {
      if (clips.every(c => validRange(c.start,c.end,c))) {
        plan = transport.plan();
        ranges = spans(plan);
      }
    } catch { /* Keep the numeric fields available for repairing invalid edits. */ }
    total = ranges.at(-1)?.[1] || 0;
    ruler.setAttribute('aria-valuemax',axis.duration);
    $('zoom').disabled=!axis.duration;
    if(!axis.duration) $('zoom').value=1;
    scale();
    $('originals').innerHTML=axis.tracks.map(({start,end,source},i)=>
      `<button class="original" data-source="${i}" style="left:${pct(start)};width:${pct(end-start)}" title="${escapeHtml(source.name)}"><span class="frames"></span><b>${number(i)}　${escapeHtml(source.name)}</b></button>`).join('');
    $('shots').innerHTML=ranges.map((_,i)=>{
      const c=clips[i],b=axis.blocks[i];
      const grip=side=>c.catch_highlight?'':`<i data-edge="${side}"></i>`;
      const info=number(i)+' · '+rangeLabel(c);
      return `<button class="shot" data-shot="${i}" style="left:${pct(b.start)};width:${pct(b.end-b.start)};top:${100*b.row/axis.rows}%;height:${100/axis.rows}%" title="${info} · 双击放大">
        <span class="frames"></span><span class="caption">${number(i)}</span>${grip('start')}${grip('end')}</button>`;
    }).join('') || (clips.length?'请检查片段时间和速度':project?'拖入视频，或从 AI 选片生成草稿':'导入视频开始剪辑');
    $('effects').innerHTML=ranges.map((_,i)=>{
      const b=axis.blocks[i],c=clips[i];
      const text=[c.focus_highlight||c.catch_highlight?'推进':'',c.speed_plan?.length?'分段变速':c.speed&&c.speed!==1?c.speed+'×':'',rows[i]?effectLabels[rows[i].effective]:''].filter(Boolean).join(' · ');
      return text?`<button class="effect" data-${rows[i]?'join':'shot'}="${i}" title="${text}" style="left:${pct(b.start)};width:${pct(b.end-b.start)};top:${100*b.row/axis.rows}%;height:${100/axis.rows}%">${text}</button>`:'';
    }).join('');
    paintMarks();
    filmstrip();
  }

  // Decode only visible strips, one seek at a time. Keep a bounded local cache.
  const cache = new Map();
  const sampler=document.createElement('video');
  sampler.muted=true;
  sampler.playsInline=true;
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
      const seek = () => { sampler.currentTime = Math.max(0,Math.min(at,sampler.duration-.08)); };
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
        const slot = slots[0], data=slot.parentNode.dataset;
        const original=axis.tracks[data.source];
        const c=original?.source ?? clips[data.shot];
        if (!c) break;
        const url = sourceUrl(c);
        const count = Math.min(30,Math.max(1,Math.round(slot.clientWidth/96)));
        for (let i=0; i<count && slot.isConnected; i++) {
          const fraction=(i+0.5)/count;
          const at=original?c.duration*fraction:c.start+(c.end-c.start)*fraction;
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
          }
        }
        slot.dataset.ready = 'true';
      }
    } finally { sampling = false; }
  }
  scroll.addEventListener('scroll',filmstrip);

  function paintMarks(){
    const layer=$('marks');
    layer.replaceChildren();
    if($('ai-marks').getAttribute('aria-pressed')==='true'){
      for(const c of workflow.picks.filter(c=>c.origin==='ai')){
        const track=axis.tracks.find(t=>(t.source.source_id??t.source.id)===c.asset_id);
        if(!track)continue;
        const a=c.source_in_ms,b=c.source_out_ms;
        const peak=c.focus?.impact_ms??c.hint_ms??c.peak_ms;
        const frac=peak>=a&&peak<b?(peak-a)/(b-a):.5;
        const btn=document.createElement('button');
        btn.title='AI 标记 · '+actionLabel(c);
        btn.title+=' '+time(a/1000)+' – '+time(b/1000);
        btn.setAttribute('aria-label',btn.title);
        btn.style.left=pct(track.start+a/1000);
        btn.style.width=pct((b-a)/1000);
        btn.style.setProperty('--peak',frac*100+'%');
        btn.onclick=()=>{
          if(busy)return;
          showAssets(false);
          workflow.openSource(track.source,c,(a+(b-a)*frac)/1000);
        };
        layer.append(btn);
      }
    }
    if(mark){
      const band=document.createElement('span');
      band.className='manual-mark';
      layer.append(band);
    }
    $('bookmark').setAttribute('aria-pressed',!!mark);
    clock();
  }
  $('ai-marks').onclick=()=>{
    const button=$('ai-marks');
    const enable=button.getAttribute('aria-pressed')!=='true'||!workflow.picks.some(c=>c.origin==='ai');
    button.setAttribute('aria-pressed',enable);
    if(enable&&!workflow.picks.some(c=>c.origin==='ai')) {
      showAssets(false);
      $('regenerate').click();
    }
    paintMarks();
  };
  const seconds = x => Math.min(axis.duration,Math.max(0,(x-rail.getBoundingClientRect().left)/rail.offsetWidth*axis.duration));
  function seekOriginal(t){
    const track=axis.tracks.find(a=>t<a.end)??axis.tracks.at(-1);
    if(!track || busy)return;
    preview('source');
    $('result').pause();
    const id=track.source.source_id??null;
    if(id!==activeSource){
      switchSource(id);
      workflow.syncProject();
      library();
      describe();
    }
    previewRequest++;
    previewEnd=null;
    const video=$('video');
    video.pause();
    video.playbackRate=1;
    video.currentTime=Math.max(0,t-track.start);
    clock();
  }
  function scrub(t,original){
    const i=clipAt(t);
    if(original||i<0||!plan[i])return seekOriginal(t);
    preview('mix');
    transport.seek(EditorModel.outputAt(plan,i,t-axis.offset(clips[i])));
  }
  $('bookmark').onclick=()=>{
    const t=pointer();
    if(!mark){
      seekOriginal(t);
      mark={at:t,source:sourceOf()};
      notice('已标记起点，移动指针后再次标记加入成片。Esc 取消');
    } else {
      if(mark.source!==sourceOf()||t<axis.offset(mark.source)||t>axis.offset(mark.source)+mark.source.duration)
        return notice('请选择同一原片内的区间，Esc 取消',true);
      if(Math.abs(t-mark.at)<.1)return notice('请移动指针，至少选择 0.1 秒',true);
      if(clips.length>=100)return notice('最多支持 100 段',true);
      const start=Math.min(t,mark.at)-axis.offset(mark.source),end=start+Math.abs(t-mark.at);
      const clip={id:crypto.randomUUID(),source_id:mark.source.source_id,start:+start.toFixed(3),end:Math.min(mark.source.duration,+end.toFixed(3)),title:'标记 '+number(clips.length),notes:'手动标记'};
      clips.push(clip);
      notice('已加入成片');
      manual.add(clip.id);
      mark=null;
      dirty=true;
      render();
      choose(clips.length-1);
    }
    paintMarks();
  };
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&mark){mark=null;paintMarks();}
  });
  function zoomTo(value){
    $('zoom').value=value;
    $('zoom').oninput();
  }
  $('fit-track').onclick=()=>zoomTo(1);
  $('magnify').onclick=()=>zoomTo(+$('zoom').value*2);
  ruler.onkeydown = e => {
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)||busy) return;
    e.preventDefault();
    const step=e.shiftKey?1:1/(axis.tracks.find(t=>pointer()<t.end)?.source.fps||30);
    scrub(e.key==='Home'?0:e.key==='End'?axis.duration:pointer()+(e.key==='ArrowLeft'?-step:step),view==='source'||mark);
  };
  let lastTap;
  rail.onpointerdown = e => {
    if (!axis.duration || busy || gesture || e.button!==0 || !e.isPrimary) return;
    const shot = e.target.closest('.shot');
    // The first click puts the playhead over the shot, so the next tap can hit either.
    if(lastTap && (shot||e.target.closest('#needle')) && e.timeStamp-lastTap.time<420 &&
       Math.abs(e.clientX-lastTap.x)<5 && Math.abs(e.clientY-lastTap.y)<5 && clips[lastTap.i]){
      const c=clips[lastTap.i];
      lastTap=null;
      zoomTo(Math.max(+$('zoom').value*2,axis.duration/(c.end-c.start)*.65));
      return;
    }
    lastTap=null;
    if (!shot || mark) {
      if (!e.target.closest('#ruler,#needle,#originals,#shots')) return;
      ruler.focus({preventScroll:true});
      e.preventDefault();
      rail.setPointerCapture(e.pointerId);
      gesture = {pointerId:e.pointerId,original:!!mark||!!e.target.closest('#originals')||view==='source'&&!e.target.closest('#shots')};
      scrub(seconds(e.clientX),gesture.original);
      return;
    }
    const i = Number(shot.dataset.shot);
    gesture = {pointerId:e.pointerId,shot,i,edge:e.target.dataset.edge,x:e.clientX,to:i,project,clip:clips[i]};
    e.target.setPointerCapture(e.pointerId);
  };
  rail.onpointermove = e => {
    const g = gesture;
    if (!g || g.pointerId !== e.pointerId) return;
    if (!g.shot) return scrub(seconds(e.clientX),g.original);
    const dx = e.clientX-g.x;
    if (!g.drag && Math.abs(dx)<5) return;
    g.drag = true;
    if (g.edge) {
      const shift=dx*axis.duration/rail.offsetWidth;
      g.value = trim({...g.clip,speed:1,speed_plan:null},g.edge,shift,sourceOf(g.clip).duration);
      const candidate = {...g.clip,[g.edge]:g.value};
      if (g.clip.speed_plan?.length) {
        const base = originalRamps.get(g.clip) || g.clip.speed_plan;
        g.ramp = resizeRamp(base,candidate.start,candidate.end);
        candidate.speed_plan = g.ramp;
      }
      g.shot.style.left=pct(axis.offset(g.clip)+candidate.start);
      g.shot.style.width=pct(candidate.end-candidate.start);
      g.shot.querySelector('.caption').textContent = '原片 '+time(g.value);
    } else {
      g.shot.style.transform = 'translateX('+dx+'px)';
      g.shot.classList.add('moving');
      const t = seconds(e.clientX);
      const i = axis.blocks.findIndex(b=>t>=b.start&&t<b.end);
      g.to = i < 0 ? ranges.length-1 : i;
      all('.shot').forEach((el,j)=>el.classList.toggle('target',j===g.to && g.i!==j));
    }
  };
  function finish(e) {
    if (!gesture || gesture.pointerId !== e.pointerId) return;
    const g = gesture;
    gesture = null;
    if (!g.drag) {
      if(g.shot&&!g.edge&&e.type==='pointerup')lastTap={time:e.timeStamp,x:e.clientX,y:e.clientY,i:g.i};
      return;
    }
    lastRail = null;
    const changed = g.edge ? g.value !== null && g.value !== g.clip[g.edge] : g.i !== g.to;
    if (changed && e.type==='pointerup' && !busy && project===g.project && clips[g.i]===g.clip) {
      joining=false;
      selected = g.clip.id;
      if (g.edge && g.value!==null) {
        if (g.ramp) {
          if (!originalRamps.has(g.clip)) originalRamps.set(g.clip,g.clip.speed_plan);
          g.clip.speed_plan = g.ramp;
        }
        g.clip[g.edge] = g.value;
        clearLostFocus(g.clip);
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
  rail.onpointerup = rail.onpointercancel = rail.onlostpointercapture = finish;
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-shot],[data-join]');
    if (!b||mark)return;
    const i=Number(b.dataset.shot ?? b.dataset.join);
    const target=b.matches('.shot')&&e.detail&&plan[i]?EditorModel.outputAt(plan,i,seconds(e.clientX)-axis.offset(clips[i])):null;
    choose(i,b.hasAttribute('data-join'),target);

  });

  function updateMessages() {
    $('job').hidden = view === 'output' || (dirty && !busy) ||
      (clips.length > 0 && $('job').textContent.includes('手动标记片段'));
    $('batch-progress').hidden = !uploadErrors.length && !busy && (
      dirty || $('batch-progress').textContent === $('job').textContent
    );
  }

  function refresh() {
    if (mark&&!sources().includes(mark.source)) mark=null;
    if (currentProject !== project?.id) {
      currentProject = project?.id;
      joining=false;
      selected = null;
      manual.clear();
      showAssets(true);
      preview('source');
      inspect('idea');
      mark=null;
      scroll.scrollLeft = 0;
    }
    if (index()<0) { selected=clips[0]?.id; joining=false; }
    if (!clips[index()+1]) joining=false;
    workflow.syncProject();
    if (!$('audio-panel').hidden) renderAudio();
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
    $('erase').disabled=busy||index()<0;
    for(const id of ['snapshot','bookmark','ai-marks']) $(id).disabled=busy||!axis.duration;
    describe();
    clock();
    $('insert-file').disabled = !project || busy || clips.length >= 100;
  }
  $('split').onclick=()=>{
    if (!total || busy || clips.length>=100) return;
    const t=pointer();
    const target=view==='mix'?transport.locate(plan,position):{index:clipAt(t)};
    const c=clips[target.index];
    if(!c)return;
    const at=Math.round((t-axis.offset(c))*1000)/1000;
    if(c.catch_highlight||at-c.start<.1||c.end-at<.1) return notice('请避开片段边界，旧版高光需先移除推进慢放再分割。',true);
    const left={...c,end:at},right={...c,id:crypto.randomUUID(),start:at};
    for(const part of [left,right]){
      if(c.speed_plan) part.speed_plan=resizeRamp(c.speed_plan,part.start,part.end);
      clearLostFocus(part);
    }
    const next=clips[target.index+1];
    if(next){
      const effect=manualTransitions.get(pairKey(c.id,next.id));
      if(effect)manualTransitions.set(pairKey(right.id,next.id),effect);
    }
    manualTransitions.set(pairKey(left.id,right.id),'cut');
    clips.splice(target.index,1,left,right);
    dirty=true;
    render();
    choose(target.index+1);
  };
  const workflow=createWorkflow({inspect,preview,choose,showAssets,refresh,thumbnail});
  const describe=setupStudio({index,choose,inspect,workflow,showAssets,renderAudio});
  document.addEventListener('editor:picks',()=>{paintMarks();describe();});
  // The save button can stay enabled over many edits. Listen for the actual
  // state update, including reorder, delete, numeric edits and transitions.
  document.addEventListener('editor:change', refresh);
  $('clips').addEventListener('change', event => {
    const i = index();
    if (clips[i]?.focus_highlight && event.target.matches('[data-key=start],[data-key=end]') &&
        validRange(clips[i].start,clips[i].end,clips[i])) {
      clearLostFocus(clips[i]);
      render();
    }
    if (view === 'mix' && ranges[i] && event.target.matches('[data-key=start],[data-key=end],[data-key=speed]')) {
      transport.seek(event.target.dataset.key === 'end' ? Math.max(ranges[i][0],ranges[i][1]-0.1) : ranges[i][0]);
    }
  });
  new MutationObserver(refresh).observe($('layout-loader'),{attributes:true,attributeFilter:['hidden']});
  new MutationObserver(refresh).observe($('batch-progress'),{childList:true});
  new MutationObserver(refresh).observe($('result'),{attributes:true,attributeFilter:['hidden','src']});
  if (project && !busy) loadCut();
  else refresh();
  if (innerWidth<=960 && !project && !sidebar.classList.contains('expanded')) $('toggle-assets').click();
})();
