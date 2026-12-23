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
  let preselect=false, mediaFilter='all';
  const manual = new Set();
  const index = () => clips.findIndex(c => c.id === selected);
  let axis=EditorModel.sourceAxis([],[]), mark=null;
  const displayDuration = () => axis.duration && (axis.duration + (preselect ? 0 : Math.max(1,axis.duration*.12)));
  const pct = seconds => (displayDuration() ? seconds / displayDuration() * 100 : 0) + '%';
  const sources=()=>project?.sources ?? (project?[project]:[]);
  const sourceTime=()=>Math.min(axis.duration,axis.offset(sourceOf()??{}) + $('video').currentTime);
  const pointer=()=>{
    if(preselect && view==='source') return sourceTime();
    if(preselect) return 0;
    if(view==='quality') return Math.min(total,$('quality-video').currentTime);
    return Math.min(total,position);
  };
  function preview(name) {
    if (preselect && name==='output') return;
    if (name !== 'source' && tool === 'mark') inspect('idea');
    if (view==='mix' && transport.auditioning && !busy) transport.seek(position);
    if (view === name) return;
    if (view === 'mix') transport.pause();
    if (view === 'source') {
      previewRequest++;
      $('video').pause();
      if ($('catch-focus').getAttribute('aria-pressed') === 'true') $('catch-focus').click();
    }
    if (view === 'output') $('result').pause();
    if (view === 'quality') $('quality-video').pause();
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
    if (tool === 'mark' && name !== tool && $('catch-focus').getAttribute('aria-pressed') === 'true') $('catch-focus').click();
    tool = name === 'mark' && !preselect ? 'idea' : name;
    $('mark-tool').hidden = tool !== 'mark';
    for (const b of all('[data-tool]')) {
      const on = b.dataset.tool === tool;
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
    sidebar.scrollTop = 0;
  }
  const pickDialog=$('preselect-dialog'), main=document.querySelector('main');
  const mainHome=document.createComment('工作台位置');
  main.before(mainHome);
  function setPicks(open) {
    if(preselect===open) return;
    preselect=open;
    mark=null;
    document.body.classList.toggle('preselect',open);
    if(open) {
      pickDialog.append(main);
      pickDialog.showModal();
      if(!sidebar.classList.contains('expanded') && innerWidth<=960) $('toggle-assets').click();
    } else {
      mainHome.after(main);
      pickDialog.close();
    }
    $('sequence-panel').setAttribute('aria-label',open?'预选时间轴':'成片时间轴');
    ruler.setAttribute('aria-label',open?'预选播放头':'成片播放头');
    for(const id of ['originals','ai-lane','manual-lane','pick-labels']) $(id).hidden=!open;
    for(const id of ['shots','edit-labels','soundtrack','split','insert-file']) $(id).hidden=open;
    scroll.scrollLeft=0;
    lastRail=null;
    showAssets(!open);
    if(open) {
      const first=workflow.included()[0];
      if(first&&!workflow.included().includes(sourceOf())) switchSource(first.source_id??null);
      inspect('mark');
    } else {
      inspect('idea');
      preview(clips.length?'mix':'source');
    }
    refresh();
  }
  $('close-preselect').onclick=()=>setPicks(false);
  pickDialog.addEventListener('cancel',event=>{event.preventDefault();setPicks(false);});
  $('start-ai-picks').onclick = () => setPicks(true);
  $('leave-picks').onclick = () => setPicks(false);
  $('show-assets').onclick = () => {setPicks(false);showAssets(true);};
  function renderAudio(){
    const own=$('show-audio').getAttribute('aria-pressed')==='true';
    const tracks=projectMusicTracks().filter(t=>!own||t.id.startsWith('upload-'));
    $('audio-list').replaceChildren(...tracks.map(track=>{
      const b=document.createElement('button');
      b.textContent=track.name+' · '+time(track.duration);
      b.disabled=!project||busy;
      b.onclick=()=>{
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
    if (!preselect && tool !== 'idea') inspect('idea');
    highlight();
    if (ranges[i]) {
      preview('mix');
      const x = rail.offsetWidth * axis.blocks[i].start / displayDuration();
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
    inspect(b.dataset.tool);
  };
  for (const b of all('[data-view]')) b.onclick = () => {
    const name = b.dataset.view;
    const fromSource=view==='source';
    if (name === 'source') {
      const at=transport.locate(plan,position);
      if(view==='mix'&&at&&!preselect) workflow.openSource(sourceOf(clips[at.index]),null,at.source);
      inspect('mark');
    }
    preview(name);
    if (name === 'mix' && !playing) {
      if(!preselect&&fromSource) transport.seek(position);
    }
    if (name === 'output') inspect('download');
  };
  const quality=$('quality-video');
  let qualityKey;
  const renderKey=()=>JSON.stringify([project?.id,clips,manualSelections(),readMix()]);
  async function renderOutput(isPreview, options) {
    const owner=project.id;
    const current=renderKey();
    if (isPreview && current===qualityKey && quality.getAttribute('src')) {
      preview('quality');
      return;
    }
    busy=true;
    status();
    let destination;
    try {
      if (!isPreview && window.showSaveFilePicker) {
        destination=await window.showSaveFilePicker({suggestedName:safeDownloadName(),
          types:[{description:'MP4 视频',accept:{'video/mp4':['.mp4']}}]});
      }
      const jobStatus=$('job');
      jobStatus.textContent=isPreview?'正在渲染成片预览…':'正在导出集锦…';
      jobStatus.hidden=false;
      setLayoutLoading(true,jobStatus.textContent);
      await save();
      const params = new URLSearchParams(isPreview ? {preview:true} : options);
      let job=await api(`/api/projects/${owner}/exports?${params}`,{method:'POST'});
      while(['queued','running'].includes(job.status)) {
        await new Promise(resolve=>setTimeout(resolve,800));
        job=await api('/api/jobs/'+job.id);
        if (job.stage==='mixing') setLayoutLoading(true,'正在混合配乐与现场声…');
      }
      if (job.status!=='completed') throw new Error(job.error||'视频渲染失败');
      if (isPreview) {
        quality.src=job.download_url;
        qualityKey=renderKey();
        preview('quality');
        notice('高清预览已就绪');
      } else if (destination) {
        setLayoutLoading(true,'正在保存集锦…');
        const response=await fetch(job.download_url);
        if(!response.ok || !response.body) throw new Error('无法读取导出视频');
        await response.body.pipeTo(await destination.createWritable());
        notice('已保存到选定位置');
      } else {
        const link=document.createElement('a');
        // Leave the filename to the download attribute in browsers without a picker.
        link.href=job.download_url+'?inline=true';
        link.download=safeDownloadName();
        link.click();
        notice('已交给浏览器下载');
      }
    } catch(error) {
      if (error.name!=='AbortError') notice(error.message,true);
    } finally {
      $('job').textContent='';
      busy=false;
      status();
    }
  }
  $('quality-preview').onclick=()=>{if(!busy&&clips.length) renderOutput(true);};
  const exportDialog = $('export-dialog');
  $('export-cancel').onclick = () => exportDialog.close();
  $('export-form').onsubmit = event => {
    event.preventDefault();
    if (busy || !clips.length) return;
    $('download-name').value = $('export-name').value;
    safeDownloadName();
    exportDialog.close();
    renderOutput(false, {resolution:$('export-size').value, quality:$('export-quality').value});
  };
  $('export').addEventListener('click',event=>{
    event.stopImmediatePropagation();
    if (busy || !clips.length) return;
    $('export-name').value = safeDownloadName();
    $('export-next').textContent = window.showSaveFilePicker ? '选择保存位置' : '导出并下载';
    $('export-help').textContent = window.showSaveFilePicker
      ? '保持画面比例。下一步选择保存位置，确认后开始导出。'
      : '当前浏览器不支持选择位置，将按浏览器下载设置保存。';
    exportDialog.showModal();
  },true);
  for (const event of ['timeupdate','seeked','play','pause']) quality.addEventListener(event,()=>{if(view==='quality') clock();});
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
  function revealVolume() {
    if ($('asset-panel').hidden) showAssets(true);
    if (innerWidth<=960 && !sidebar.classList.contains('expanded')) $('toggle-assets').click();
    const selected=!!$('music-select').value;
    if (!selected || (mediaFilter!=='audio' && mediaFilter!=='all')) document.querySelector('[data-asset-kind=audio]').click();
    $(selected?'mix-volume':'upload-label').scrollIntoView({block:'nearest'});
  }
  $('music-select').addEventListener('change',()=>{ if ($('music-select').value) revealVolume(); });
  $('remove-music').onclick=()=>{
    $('music-select').value='';
    $('music-select').dispatchEvent(new Event('change',{bubbles:true}));
  };
  const renderMusicClip=setupMusicClip({
    span:displayDuration,
    playhead:()=>view==='mix' ? position : null,
    open:revealVolume
  });
  $('draft-indicator').onclick=()=>transport.seek(position);
  $('play-sequence').onclick = () => {
    if(preselect) {
      preview('source');
      const video=$('video');
      if(video.paused){previewEnd=null;video.play().catch(err=>notice(err.message,true));}
      else video.pause();
      return;
    }
    if (view==='quality') {
      if (quality.paused) quality.play().catch(err=>notice(err.message,true));
      else quality.pause();
      return;
    }
    preview('mix');
    $('mix-play').click();
  };
  $('mix-video').parentElement.addEventListener('click',()=> $('mix-play').click());

  function thumbnail(img,s,at){
    const params=new URLSearchParams({at_ms:Math.round(at*1000)});
    if(s.source_id) params.set('source_id',s.source_id);
    img.loading='lazy';
    img.src='/api/projects/'+project.id+'/thumbnail?'+params;
  }

  function removeButton(item,isAudio=false) {
    const button=$('remove-source').content.firstElementChild.cloneNode(true);
    button.title='移除「'+item.name+'」';
    button.setAttribute('aria-label',button.title);
    button.disabled=busy||!project;
    button.onclick=()=>removeAsset(item,isAudio);
    return button;
  }

  function library() {
    const sources = project?.sources ?? (project ? [project] : []);
    const tracks=projectMusicTracks();
    const trackId=$('music-select').value;
    const selectedTrack=musicTracks.find(t=>t.id===trackId);
    const volume=$('mix-volume');
    volume.disabled=$('mix-fields').disabled;
    volume.hidden=!trackId || !['all','audio'].includes(mediaFilter);
    if (volume.dataset.track!==trackId) {
      volume.dataset.track=trackId;
      $('volume-track').textContent=selectedTrack?.name??'音乐文件已移走';
      for (const card of all('.audio-asset')) card.setAttribute('aria-pressed',card.dataset.track===trackId);
    }
    const key = JSON.stringify([project?.id,activeSource,busy,mediaFilter,sources.map(s=>[s.source_id,s.status]),tracks.map(t=>t.id)]);
    if (lastLibrary === key) return;
    lastLibrary = key;
    const items=sources.map((s,i)=>({s,i})).filter(({s})=>mediaFilter==='all'||mediaFilter===(s.kind??'video'));
    $('asset-list').innerHTML = items.map(({s,i}) => {
      const label = time(s.duration);
      return `<div class="asset-row">
        <button data-asset="${i}" draggable="${!busy}" aria-pressed="${s===sourceOf()}" ${busy?'disabled':''}>
          <img alt="" draggable="false"><span title="${escapeHtml(s.name)}">${escapeHtml(s.name)}</span>
          <small>${s.kind==='image'?'图片':label}</small>
        </button>
        <button data-insert="${i}" aria-label="原片 ${i+1} 整段加入导轨" title="整段加入导轨" ${busy?'disabled':''}>＋</button>
      </div>`;
    }).join('');
    items.forEach(({s,i}) => {

      const button = document.querySelector('[data-asset="'+i+'"]');
      button.after(removeButton(s));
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
    if (['all','audio'].includes(mediaFilter)) {
      for(const track of tracks) {
        const card=document.createElement('button');
        card.className='audio-asset';
        card.dataset.track=track.id;
        card.setAttribute('aria-pressed',track.id===trackId);
        card.textContent=track.name;
        card.title='用作配乐 · '+time(track.duration);
        card.disabled=busy||!project;
        card.onclick=()=>{
          if ($('music-select').value===track.id) return revealVolume();
          $('music-select').value=track.id;
          $('music-select').dispatchEvent(new Event('change',{bubbles:true}));
        };
        const row=document.createElement('div');
        row.className='asset-row';
        row.append(card,removeButton(track,true));
        $('asset-list').append(row);
      }
    }
  }
  for(const button of all('[data-asset-kind]')) button.onclick=()=>{
    mediaFilter=button.dataset.assetKind;
    $('asset-list').parentElement.scrollTop=0;
    for(const b of all('[data-asset-kind]')) b.setAttribute('aria-pressed',b===button);
    library();
  };

  function clock() {
    const t=pointer();
    const i=transport.locate(plan,t)?.index;
    const block=axis.blocks[i];
    $('split').disabled=busy||!total||!block||t<=block.start||t>=block.end;
    $('needle').hidden=!axis.duration;
    $('needle').style.left=pct(t);
    ruler.setAttribute('aria-valuenow', t.toFixed(3));
    $('cursor').textContent=time(t);
    if ((playing||!$('video').paused||!$('quality-video').paused) && !transport.auditioning && axis.duration) {
      const x = rail.offsetWidth * t / displayDuration();
      if (x > scroll.scrollLeft + scroll.clientWidth || x < scroll.scrollLeft) scroll.scrollLeft = Math.max(0,x-32);
    }
    if(mark){
      const band=$('marks').querySelector('.manual-mark');
      if(band&&preselect){
        const start=axis.offset(mark.source)+mark.at;
        band.style.left=pct(Math.min(start,t));
        band.style.width=pct(Math.abs(t-start));
      }
    }
  }
  for(const id of ['video','result']){
    $(id).addEventListener('timeupdate',clock);
    $(id).addEventListener('seeking',clock);
  }
  function sourcePlayIcon() {
    if(!preselect)return;
    const active=view==='source'&&!$('video').paused;
    $('play-sequence').querySelector('path').setAttribute('d',active?'M5 4H10V20H5ZM14 4H19V20H14Z':'M6 3L21 12L6 21Z');
    const label=active?'暂停原片':'播放原片';
    $('play-sequence').title=label;
    $('play-sequence').setAttribute('aria-label',label);
  }
  for(const event of ['play','pause','ended']) $('video').addEventListener(event,sourcePlayIcon);
  $('mix-position').addEventListener('mixclock', e => {
    $('draft-indicator').hidden=!e.detail.audition;
    if (!e.detail.audition) position = e.detail.position;
    if (playing !== e.detail.active) {
      playing = e.detail.active;
      const label = playing ? '暂停混剪' : '播放混剪';
      const icon = playing ? 'M5 4H10V20H5ZM14 4H19V20H14Z' : 'M6 3L21 12L6 21Z';
      for (const button of e.detail.audition||preselect ? [$('mix-play')] : [$('mix-play'), $('play-sequence')]) {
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
    const span = displayDuration() || 30;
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
    if (axis.duration) scroll.scrollLeft = rail.offsetWidth * pointer() / displayDuration() - scroll.clientWidth/2;
  };

  function sequence() {
    const mix = readMix(), rows = project ? transitionRows() : [];
    const track = musicTracks.find(m=>m.id===mix.music_id);
    const musicEnd=track && !preselect && mix.duration>0 ? mix.timeline_start+mix.duration : 0;
    const key = JSON.stringify([preselect,project?.id,workflow.included().map(s=>[s.source_id,s.duration]),clips,rows,Math.max(0,musicEnd-total)],
      (k,v)=>k==='gain'?undefined:v);
    if (lastRail !== key) {
      lastRail = key;
      drawShots(rows,musicEnd);
    }
    renderMusicClip(mix,track);
  }

  function drawShots(rows,musicEnd) {
    ranges = []; plan=[];
    try {
      if (clips.every(c => validRange(c.start,c.end,c))) {
        plan = transport.plan();
        ranges = spans(plan);
      }
    } catch { /* Keep the numeric fields available for repairing invalid edits. */ }
    total = ranges.at(-1)?.[1] || 0;
    axis=preselect ? EditorModel.sourceAxis(workflow.included(),[]) : {
      tracks:[],duration:Math.max(total,musicEnd),offset:()=>0,rows:1,
      blocks:ranges.map(([start,end])=>({start,end,row:0}))
    };
    ruler.setAttribute('aria-valuemax',preselect?axis.duration:total);
    $('zoom').disabled=!axis.duration;
    if(!axis.duration) $('zoom').value=1;
    scale();
    $('originals').innerHTML=axis.tracks.map(({start,end,source},i)=>
      `<button class="original" data-source="${i}" style="left:${pct(start)};width:${pct(end-start)}" title="${escapeHtml(source.name)}"><span class="frames"></span><b>${number(i)}　${escapeHtml(source.name)}</b></button>`).join('');
    $('shots').innerHTML=(preselect?[]:ranges).map((_,i)=>{
      const c=clips[i],b=axis.blocks[i];
      const grip=side=>c.catch_highlight?'':`<i data-edge="${side}"></i>`;
      const title=c.title||sourceOf(c)?.name||number(i);
      const text=c.focus_highlight||c.catch_highlight?' · 推进':'';
      const sections=plan[i].sections, length=b.end-b.start;
      const speeds=length>0 && (sections.length>1 || sections[0].speed!==1)
        ? sections.filter(s=>s.outputEnd>b.start).map(s=>{
          const start=Math.max(b.start,s.outputStart), rate=Number(s.speed.toFixed(2))+'×';
          return `<span class="speed-span" style="left:${100*(start-b.start)/length}%;width:${100*(s.outputEnd-start)/length}%" title="${rate}">${rate}</span>`;
        }).join('') : '';
      return `<button class="shot" data-shot="${i}" style="left:${pct(b.start)};width:${pct(b.end-b.start)}" title="${escapeHtml(title)} · ${rangeLabel(c)}">
        <span class="frames"></span>${speeds}<span class="caption">${escapeHtml(title)}${text}</span>${grip('start')}${grip('end')}</button>`;
    }).join('') || (clips.length&&!ranges.length?'请检查片段时间和速度':'');
    $('effects').innerHTML=(preselect?[]:rows).map((row,i)=>{
      const b=axis.blocks[i], label=effectLabels[row.effective]+(row.duration?' '+row.duration.toFixed(2)+' 秒':'');
      return b?`<button class="effect" data-join="${i}" title="${label}" aria-label="调整转场 · ${label}" style="left:${pct(b.end)}"><svg class="line-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5L12 12L3 19ZM21 5L12 12L21 19Z"/></svg></button>`:'';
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
    drawPicks();
    if(mark){
      const band=document.createElement('span');
      band.className='manual-mark';
      layer.append(band);
    }
    $('bookmark').setAttribute('aria-pressed',!!mark);
    clock();
  }
  function drawPicks() {
    if(!preselect)return;
    for(const origin of ['ai','manual']){
      const lane=$(origin+'-lane');
      lane.replaceChildren();
      const items=axis.tracks.flatMap(({source,start})=>workflow.picks
        .filter(c=>c.origin===origin&&c.asset_id===(source.source_id??source.id))
        .map(c=>({source,c,start:start+c.source_in_ms/1000,end:start+c.source_out_ms/1000})))
        .sort((a,b)=>a.start-b.start);
      const ends=[];
      for(const item of items){
        const row=ends.findIndex(end=>end<=item.start);
        item.row=row<0?ends.length:row;
        ends[item.row]=item.end;
      }
      items.forEach(({source,c,start,end,row},index)=>{
        const button=document.createElement('button');
        button.className='pick-block';
        button.dataset.pick=c.id;
        button.setAttribute('aria-pressed',workflow.active===c);
        button.classList.toggle('unchecked',!c.checked);
        button.style.left=pct(start);
        button.style.width=pct(end-start);
        button.style.top=100*row/ends.length+'%';
        button.style.height=100/ends.length+'%';
        button.textContent=(origin==='ai'?actionLabel(c):'人工')+' '+number(index);
        button.title=button.textContent+' · '+time(c.source_in_ms/1000)+' – '+time(c.source_out_ms/1000);
        for(const edge of ['start','end']){
          const grip=document.createElement('i');
          grip.dataset.pickEdge=edge;
          button.append(grip);
        }
        button.onclick=()=>{
          workflow.openSource(source,c,c.source_in_ms/1000);
          const row=$('picks').querySelector('[data-candidate-id="'+CSS.escape(c.id)+'"]');
          if(row) {
            row.querySelector('button').focus({preventScroll:true});
            row.scrollIntoView({block:'nearest'});
          }
        };
        lane.append(button);
      });
    }
  }
  $('ai-marks').onclick=()=>setPicks(!preselect);
  const seconds = x => Math.min(axis.duration,Math.max(0,(x-rail.getBoundingClientRect().left)/rail.offsetWidth*displayDuration()));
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
    const point=Math.min(track.source.duration,Math.max(0,t-track.start));
    const request=previewRequest;
    const seek=()=>{if(request===previewRequest){video.currentTime=point;clock();}};
    if(video.readyState>=1) seek();
    else video.addEventListener('loadedmetadata',seek,{once:true});
    clock();
  }
  function scrub(t){
    if(preselect) return seekOriginal(t);
    if(!plan.length) return;
    if(view==='quality' && quality.readyState>=1) {
      quality.currentTime=Math.min(quality.duration,t);
      return;
    }
    preview('mix');
    transport.seek(Math.max(0,Math.min(total,t)));
  }
  $('bookmark').onclick=()=>{
    const at=!preselect&&view!=='source'?transport.locate(plan,pointer()):null;
    const source=at?sourceOf(clips[at.index]):sourceOf();
    const t=at?.source??$('video').currentTime;
    if(!source || (preselect&&!workflow.included().includes(source))) return;
    if(!mark){
      mark={at:t,source};
      notice(preselect?'起点已标记，再次标记加入人工轨。':'起点已标记，再次标记加入成片。');
    } else {
      if(mark.source!==source)
        return notice('请选择同一原片内的区间，Esc 取消',true);
      if(Math.abs(t-mark.at)<.1)return notice('请移动指针，至少选择 0.1 秒',true);
      const start=Math.min(t,mark.at),end=Math.min(source.duration,Math.max(t,mark.at));
      if(preselect){
        mark=null;
        workflow.addManual(source,Math.round(start*1000),Math.min(Math.floor(source.duration*1000),Math.round(end*1000)));
        return paintMarks();
      }
      if(clips.length>=100)return notice('最多支持 100 段',true);
      const clip={id:crypto.randomUUID(),source_id:source.source_id,start:+start.toFixed(3),end,title:'标记 '+number(clips.length),notes:'手动标记'};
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
    if(e.key!=='Delete'||!preselect||busy||workflow.generating) return;
    const target=e.target instanceof Element?e.target:null;
    if(target?.closest('input:not([type=checkbox]),textarea,select,[contenteditable]')) return;
    const id=target?.closest('[data-candidate-id]')?.dataset.candidateId ?? target?.closest('[data-pick]')?.dataset.pick;
    const pick=id?workflow.picks.find(item=>item.id===id):workflow.active;
    if(!pick) return;
    e.preventDefault();
    workflow.removePick(pick);
    refresh();
    $('close-preselect').focus({preventScroll:true});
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
    scrub(Math.max(0,Math.min(axis.duration,e.key==='Home'?0:e.key==='End'?axis.duration:pointer()+(e.key==='ArrowLeft'?-step:step))));
  };
  $('erase').addEventListener('click',e=>{
    if(!preselect)return;
    e.stopImmediatePropagation();
    workflow.removePick(workflow.active);
    refresh();
  },true);
  let lastTap;
  rail.onpointerdown = e => {
    if (!axis.duration || busy || gesture || e.button!==0 || !e.isPrimary) return;
    if(preselect){
      const block=e.target.closest('[data-pick]');
      const edge=e.target.dataset.pickEdge;
      const pick=workflow.picks.find(c=>c.id===block?.dataset.pick);
      const at=seconds(e.clientX);
        const track=axis.tracks.find(t=>pick?(t.source.source_id??t.source.id)===pick.asset_id:at<t.end)??axis.tracks.at(-1);
      const make=!block&&e.target.closest('#manual-lane');
      if((edge||make)&&!workflow.generating){
        e.preventDefault();
        const point=Math.round((at-track.start)*1000);
        gesture={pointerId:e.pointerId,track,edge,pick,point,block,preselect:true,make:!!make};
        rail.setPointerCapture(e.pointerId);
      } else if(!block && e.target.closest('#ruler,#needle,#originals,#ai-lane,#manual-lane')){
        e.preventDefault();
        ruler.focus({preventScroll:true});
        gesture={pointerId:e.pointerId};
        rail.setPointerCapture(e.pointerId);
        scrub(at);
      }
      return;
    }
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
    if (!shot) {
      if (!e.target.closest('#ruler,#needle,#originals,#shots')) return;
      ruler.focus({preventScroll:true});
      e.preventDefault();
      rail.setPointerCapture(e.pointerId);
      gesture = {pointerId:e.pointerId};
      scrub(seconds(e.clientX));
      return;
    }
    const i = Number(shot.dataset.shot);
    gesture = {pointerId:e.pointerId,shot,i,edge:e.target.dataset.edge,x:e.clientX,to:i,project,clip:clips[i]};
    e.target.setPointerCapture(e.pointerId);
  };
  rail.onpointermove = e => {
    const g = gesture;
    if (!g || g.pointerId !== e.pointerId) return;
    if(g.preselect){
      const max=Math.floor(g.track.source.duration*1000);
      const at=Math.max(0,Math.min(max,Math.round((seconds(e.clientX)-g.track.start)*1000)));
      g.value=at;
      if(g.make){
        if(!g.block){
          g.block=document.createElement('span');
          g.block.className='pick-block drawing';
          $('manual-lane').append(g.block);
        }
        g.block.style.left=pct(g.track.start+Math.min(at,g.point)/1000);
        g.block.style.width=pct(Math.abs(at-g.point)/1000);
      } else {
        const a=g.edge==='start'?Math.min(g.pick.source_out_ms-1,at):g.pick.source_in_ms;
        const b=g.edge==='end'?Math.max(g.pick.source_in_ms+1,at):g.pick.source_out_ms;
        g.value=g.edge==='start'?a:b;
        g.block.style.left=pct(g.track.start+a/1000);
        g.block.style.width=pct((b-a)/1000);
      }
      return;
    }
    if (!g.shot) return scrub(seconds(e.clientX));
    const dx = e.clientX-g.x;
    if (!g.drag && Math.abs(dx)<5) return;
    g.drag = true;
    if (g.edge) {
      const shift=dx*displayDuration()/rail.offsetWidth;
      g.value = trim(g.clip,g.edge,shift,sourceOf(g.clip).duration);
      const candidate = {...g.clip,[g.edge]:g.value};
      if (g.clip.speed_plan?.length) {
        const base = originalRamps.get(g.clip) || g.clip.speed_plan;
        g.ramp = resizeRamp(base,candidate.start,candidate.end);
        candidate.speed_plan = g.ramp;
      }
      const block=axis.blocks[g.i];
      const width=block.end-block.start+editedClipDuration(candidate)-editedClipDuration(g.clip);
      g.shot.style.left=pct(g.edge==='start'?block.end-width:block.start);
      g.shot.style.width=pct(Math.max(.02,width));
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
    if(g.preselect){
      if(e.type==='pointerup'&&g.value!==undefined){
        if(g.make){
          const limit=Math.floor(g.track.source.duration*1000);
          const start=Math.max(0,Math.min(limit,Math.min(g.point,g.value)));
          const end=Math.min(limit,Math.max(g.point,g.value));
          workflow.addManual(g.track.source,start,end);
        } else workflow.trimPick(g.pick,g.edge,g.value);
      }
      drawPicks();
      return;
    }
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
    if (!b||preselect)return;
    const i=Number(b.dataset.shot ?? b.dataset.join);
    const target=b.matches('.shot')&&e.detail&&plan[i]?Math.max(ranges[i][0],Math.min(ranges[i][1]-.001,seconds(e.clientX))):null;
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
      if (preselect) setPicks(false);
      else showAssets(true);
      preview('source');
      inspect('idea');
      mark=null;
      scroll.scrollLeft = 0;
      qualityKey=null;
      quality.removeAttribute('src');
      quality.load();
    }
    if (index()<0) { selected=clips[0]?.id; joining=false; }
    if (!clips[index()+1]) joining=false;
    workflow.syncProject();
    if (!$('audio-panel').hidden) renderAudio();
    const output = !$('result').hidden;
    document.querySelector('[data-view=output]').disabled = !output || busy;
    document.querySelector('[data-view=mix]').disabled = preselect || !clips.length || busy;
    $('quality-preview').disabled = preselect || !clips.length || busy;
    if(view==='quality' && qualityKey!==renderKey()) preview(clips.length?'mix':'source');
    $('download-hint').hidden = output;
    updateMessages();
    $('upload-label').setAttribute('aria-disabled', $('file').disabled);
    if ((!clips.length && view==='mix' && !transport.auditioning) || (!output && view==='output')) preview('source');
    if(preselect && view==='source' && !workflow.included().includes(sourceOf())){
      const first=workflow.included()[0];
      if(first) switchSource(first.source_id??null);
    }
    library();
    sequence();
    highlight();
    $('play-sequence').disabled = busy || !layoutLoader.hidden || (preselect?!sourceOf():!total);
    sourcePlayIcon();
    $('erase').disabled=busy||(preselect?!workflow.active||workflow.generating:index()<0);
    for(const id of ['snapshot','bookmark']) $(id).disabled=busy||!sourceOf();
    $('ai-marks').disabled=busy||!sources().some(s=>s.kind!=='image');
    $('ai-marks').setAttribute('aria-pressed',preselect);
    describe();
    clock();
    $('insert-file').disabled = !project || busy || clips.length >= 100;
  }
  $('split').onclick=()=>{
    if (!total || busy || clips.length>=100) return;
    const target=transport.locate(plan,pointer());
    if(!target)return;
    const c=clips[target.index];
    if(!c)return;
    const at=Math.round(target.source*1000)/1000;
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
    manualTransitions.set(pairKey(left.id,right.id),{override:'cut'});
    clips.splice(target.index,1,left,right);
    dirty=true;
    render();
    choose(target.index+1);
  };
  const workflow=createWorkflow({inspect,preview,choose,showAssets,refresh,thumbnail,leavePicks:()=>setPicks(false)});
  const describe=setupStudio({index,choose,renderAudio,
    speedTime:()=>{
      const target=transport.locate(plan,pointer());
      return target?.index===index()?target.source:NaN;
    },
    updateSpeed:()=>{
      const target=transport.locate(plan,pointer()), i=index();
      originalRamps.delete(clips[i]);
      dirty=true;
      render();
      if(target?.index===i && plan[i]) transport.seek(EditorModel.outputAt(plan,i,target.source));
    }
  });
  document.addEventListener('editor:picks',()=>{
    paintMarks();
    describe();
    if (preselect) $('erase').disabled=busy||!workflow.active||workflow.generating;
  });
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
  new MutationObserver(()=>{
    if (!layoutLoader.hidden) {
      previewRequest++;
      $('video').pause();
      if (view==='mix') transport.pause();
      quality.pause();
      $('result').pause();
    }
    refresh();
  }).observe(layoutLoader,{attributes:true,attributeFilter:['hidden']});
  new MutationObserver(refresh).observe($('batch-progress'),{childList:true});
  new MutationObserver(refresh).observe($('result'),{attributes:true,attributeFilter:['hidden','src']});
  if (project && !busy) loadCut();
  else refresh();
  if (innerWidth<=960 && !project && !sidebar.classList.contains('expanded')) $('toggle-assets').click();
})();
