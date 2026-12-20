// Source selections are independent of the output timeline. Only apply() edits clips.
function actionLabel(c) {
  const names={sky:'Sky',layout:'Layout'};
  return names[c.action] || (names[c.action_hint] ? '疑似 '+names[c.action_hint] : '待确认');
}

function createWorkflow({inspect, preview, choose, showAssets, refresh, thumbnail}) {
  let pid, candidates=[], active, pending, searching=false, generating=false, epoch=0;
  const sources=()=>project?.sources ?? (project ? [project] : []);
  const assetId=s=>s?.source_id ?? s?.id;
  const source=id=>sources().find(s=>assetId(s)===id);
  const endpoint=path=>'/api/projects/'+pid+path;
  const post=(path,data)=>api(endpoint(path),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  // Match the visible order even if the second recording is marked first.
  const selected=()=>sources().flatMap(s=>candidates.filter(c=>c.asset_id===assetId(s)&&c.checked));
  const ms=n=>Math.round(n*1000);
  const label=actionLabel;
  const range=c=>time(c.source_in_ms/1000)+' – '+time(c.source_out_ms/1000);
  const storeKey=()=>'panjian-picks-'+pid;
  const statusText=text=>{ $('draft-status').textContent=text; };
  function controls(){
    const count=candidates.filter(c=>c.checked).length;
    $('new-project').disabled=busy;
    $('regenerate').disabled=busy||searching||!sources().length;
    $('generate').disabled=busy||generating||!count;
    $('generate').textContent=generating?'正在编排…':'生成剪辑草稿'+(count?' · '+count:'');
    $('selection-info').textContent=count+'/'+candidates.length;
    $('source-range').hidden=!sourceOf();
    $('upload-audio').disabled=!project||busy;
    $('timeline').parentNode.hidden=!sourceOf();
    $('mark-tool').querySelector('.catch-builder').hidden=!sourceOf();
    $('add-pick').disabled=busy;
    $('actions').disabled=busy||searching;
    $('regenerate').textContent=searching?'正在找片…':'重新找片';
    for(const input of $('picks').querySelectorAll('button,input')) input.disabled=busy;
    $('add-pick').textContent=active?'确认选区':'加入待选';
    $('clear-focus').hidden=!active?.focus;
    $('set-focus').hidden=$('candidate-kind').hidden=!active;
    $('candidate-title').textContent=active?'候选属性':'原片选区';
    $('candidate-info').textContent=sourceOf() ? sourceOf().name+(active?' · '+(active.origin==='ai'?'AI 候选':'人工补选'):' · 用导轨标记选段'):'请先导入原片';
    $('focus-state').textContent=active ? (active.focus?'已手动定位 · 推进慢放':'待定位 · 可直接生成普通片段，或在下方标记触盘和推进中心'):'';
    $('proposed').hidden=!pending;
    $('catch-add').hidden=!!active;
  }
  function paint() {
    controls();
    if (pid) {
      try {sessionStorage.setItem(storeKey(),JSON.stringify(candidates));}
      catch { statusText('浏览器无法暂存待选列表，刷新前请先应用并保存草稿。'); }
    }
    $('pick-description').textContent=candidates.length?'按原片分组 · 勾选后生成草稿':'暂无候选，可从项目素材划定范围补选。';
    document.dispatchEvent(new CustomEvent('editor:picks',{detail:candidates}));
    const list=$('picks');
    list.replaceChildren();
    for (const s of sources()) {
      const rows=candidates.filter(c=>c.asset_id===assetId(s));
      if (!rows.length) continue;
      const heading=document.createElement('h3');
      heading.textContent=s.name;
      list.append(heading);
      for (const c of rows) {
        const row=document.createElement('div');
        row.className='pick-row';
        const name=(c.origin==='ai'?'AI 候选':'人工补选')+' · '+label(c);
        row.innerHTML='<input type="checkbox"><button><img alt="" draggable="false"><span></span></button>';
        const [input,button]=row.children;
        input.setAttribute('aria-label','选择 '+name+' '+range(c));
        input.checked=c.checked;
        input.disabled=busy;
        input.onchange=()=>{ c.checked=input.checked; paint(); };
        button.setAttribute('aria-pressed',active===c);
        button.disabled=busy;
        button.querySelector('span').innerHTML=name+'<small>'+range(c)+'</small><small>'+(c.focus?'已定位':'待定位')+'</small>';
        thumbnail(button.firstChild,s,(c.source_in_ms+c.source_out_ms)/2000);
        button.onclick=()=>openSource(s,c);
        list.append(row);
      }
    }
  }
  function syncProject(){
    if (project?.id===pid && active && active.asset_id!==assetId(sourceOf())) {
      active=null;
      paint();
    }
    if (project?.id!==pid) {
      epoch++;
      pid=project?.id;
      active=pending=null;
      searching=generating=false;
      $('search-state').textContent='';
      statusText('');
      try {candidates=JSON.parse(sessionStorage.getItem(storeKey())||'[]').filter(c=>source(c.asset_id));}
      catch {candidates=[];}
      paint();
    }
    controls();
    showRange();
  }
  function showRange(){
    const d=sourceOf()?.duration;
    const a=$('start').valueAsNumber,b=$('end').valueAsNumber;
    const box=$('selection-box');
    box.hidden=!d||!validRange(a,b);
    if (!box.hidden) {
      box.style.left=a/d*100+'%';
      box.style.width=(b-a)/d*100+'%';
    }
  }
  function openSource(s,c=null,at=null){
    if (busy||!s) return;
    active=c;
    if (activeSource!==(s.source_id??null)) switchSource(s.source_id??null);
    inspect('mark');
    window.clearCatchFocus(c?.focus);
    if (c) {
      $('start').value=c.source_in_ms/1000;
      $('end').value=c.source_out_ms/1000;
      $('action-kind').value=c.action;
      if(c.action!=='unknown') $('catch-kind').value=c.action;
    } else {
      $('start').value=0;
      $('end').value=Math.floor(s.duration*1000)/1000;
    }
    showRange();
    paint();
    refresh();
    if(at!==null){
      previewRequest++;
      previewEnd=null;
      $('video').pause();
      $('video').currentTime=at;
    }else playSource({source_id:s.source_id??null,start:+$('start').value,end:+$('end').value},'preview',1);
  }
  function changeRange(add=false){
    showRange();
    const a=$('start').valueAsNumber,b=$('end').valueAsNumber;
    if (!validRange(a,b)||ms(b)<=ms(a)) {
      if (add) notice('请在原片时长内设置有效的入点和出点',true);
      return false;
    }
    if (!active && add) {
      active={id:crypto.randomUUID(),asset_id:assetId(sourceOf()),origin:'manual',action:'unknown',checked:true};
      candidates.push(active);
      $('action-kind').value='unknown';
    }
    if (active) {
      active.source_in_ms=ms(a);
      active.source_out_ms=ms(b);
      if (active.focus && (ms(a)+140>=active.focus.impact_ms||ms(b)-180<=active.focus.impact_ms)) delete active.focus;
      if (previewEnd!==null) previewEnd=b;
      paint();
    }
    return true;
  }
  for (const handle of document.querySelectorAll('[data-bound]')) {
    handle.onclick=e=>e.stopPropagation();
    handle.onpointerdown=e=>{
      if (busy||!e.isPrimary||e.button!==0) return;
      e.preventDefault();
      $('video').pause();
      previewEnd=null;
      handle.setPointerCapture(e.pointerId);
    };
    handle.onpointermove=e=>{
      if (!handle.hasPointerCapture(e.pointerId) || !sourceOf()) return;
      const rect=$('timeline').getBoundingClientRect();
      const key=handle.dataset.bound;
      const at=ms((e.clientX-rect.left)/rect.width*sourceOf().duration);
      const limit=Math.floor(sourceOf().duration*1000);
      const start=ms(+$('start').value), end=ms(+$('end').value);
      const point=key==='start'?Math.max(0,Math.min(end-1,at)):Math.min(limit,Math.max(start+1,at));
      $(key).value=point/1000;
      $('video').currentTime=point/1000;
      showRange();
    };
    handle.onlostpointercapture=()=>changeRange();
  }
  for (const key of ['start','end']) {
    $(key).addEventListener('input',()=>changeRange());
    $('mark-'+key).addEventListener('click',()=>changeRange());
  }
  $('add-pick').onclick=()=>{
    if(!changeRange(true)) return;
    active.checked=true;
    paint();
    showAssets(false);
    statusText('已勾选此区间，可继续补选或生成草稿。');
  };
  $('action-kind').onchange=e=>{
    active.action=e.target.value;
    if (active.action==='unknown') delete active.focus;
    else $('catch-kind').value=active.action;
    paint();
  };
  $('clear-focus').onclick=()=>{
    if (!active) return;
    delete active.focus;
    window.clearCatchFocus();
    paint();
  };
  $('set-focus').onclick=()=>{
    const f=window.readCatchFocus();
    if (!active||!f) return notice('请设置触盘时间，再点击「选择推进中心」并在原片上点选接盘人。',true);
    if (!(active.source_in_ms+140<f.impact_ms && f.impact_ms<active.source_out_ms-180))
      return notice('触盘前后请分别保留超过 0.14 秒和 0.18 秒',true);
    active.focus=f;
    active.action=$('action-kind').value=$('catch-kind').value;
    paint();
  };
  async function search(ids) {
    if (!ids.length) return;
    if (searching) ids=sources().map(assetId);
    const token=++epoch;
    searching=true;
    controls();
    const scope=$('actions').value;
    $('search-state').textContent='正在找片 · '+ids.length+' 条原片';
    try {
      const data=await post('/candidates',{project_id:pid,asset_ids:ids,actions:scope==='both'?['sky','layout']:[scope]});
      if(token!==epoch) return;
      if(data.project_id!==pid) throw new Error('找片返回的项目不一致');
      if (!Array.isArray(data.candidates) || data.candidates.some(c=>!source(c.asset_id) ||
          !Number.isInteger(c.source_in_ms) || !Number.isInteger(c.source_out_ms) ||
          c.source_in_ms<0 || c.source_out_ms<=c.source_in_ms || c.source_out_ms>ms(source(c.asset_id).duration)))
        throw new Error('候选素材或时间范围无效，已保留上次选择');
      const keep=new Map(candidates.map(c=>[c.id,c]));
      candidates=candidates.filter(c=>c.origin==='manual'||!ids.includes(c.asset_id));
      for (const c of data.candidates) {
        if(!source(c.asset_id))continue;
        const old=keep.get(c.id);
        candidates.push(old?Object.assign(old,{peak_ms:c.peak_ms,hint_ms:c.hint_ms,action_hint:c.action_hint}):{...c,checked:false});
      }
      for(const old of keep.values()){
        if((old.checked||old===active)&&source(old.asset_id)&&!candidates.includes(old)) candidates.push(old);
      }
      const requested=scope==='both'?'Sky / Layout':scope==='sky'?'Sky':'Layout';
      const status=data.candidates.length?'找到 '+data.candidates.length+' 个候选':'未找到候选，可人工补选';
      $('search-state').textContent=status+(data.mode==='local_motion'?' · '+requested+' 需人工确认':'');
      paint();
    } catch(err) {
      if(token===epoch) $('search-state').textContent=err.message+' · 请在待选页重试';
    } finally { if(token===epoch){ searching=false; controls(); } }
  }
  $('regenerate').onclick=()=>search(sources().map(assetId));
  document.addEventListener('assets:added',e=>search(e.detail));
  document.addEventListener('editor:loaded',()=>{
    active=pending=null;
    candidates=candidates.filter(c=>source(c.asset_id));
    paint();
    showRange();
  });
  $('new-project').onclick=async()=>{
    if (busy||dirty&&!confirm('当前有未保存修改，确定新建空项目吗？')) return;
    busy=true; status();
    try {
      const p=await api('/api/batches',{method:'POST'});
      await refreshProjects(p.id);
      await openProject(p.id);
    } catch(err){busy=false;status();notice(err.message,true);}
  };
  const library=document.querySelector('.library');
  library.addEventListener('dragover',e=>{
    if(e.dataTransfer.types.includes('Files')){e.preventDefault();library.classList.add('dropping');}
  });
  library.addEventListener('dragleave',e=>{if(!library.contains(e.relatedTarget)) library.classList.remove('dropping');});
  library.addEventListener('drop',e=>{
    e.preventDefault();
    library.classList.remove('dropping');
    window.importAssets([...e.dataTransfer.files]);
  });
  const snapshot=()=>JSON.stringify([pid,project.revision??0,clips,manualSelections(),readMix(),selected()]);
  const media=()=>[...sources().map(s=>({id:assetId(s),kind:'video',duration_ms:ms(s.duration)})),
    ...musicTracks.map(s=>({id:s.id,kind:'audio',duration_ms:ms(s.duration)}))];
  function valid(token,version) {
    if (token!==snapshot() || busy || version!==(project.revision??0))
      throw new Error('项目版本或选区已变化，已保留当前编辑。请重新生成草稿。');
  }
  async function apply(proposal,append){
    const {draft,token}=proposal;
    const current=await api(endpoint(''));
    if (proposal.review && pending!==proposal) return;
    valid(token,current.revision??0);
    const result=loadDraft(draft,pid,project.revision??0,media());
    const start=append?clips.length:0;
    if (start+result.clips.length>100) throw new Error('超过导轨 100 段上限');
    if (!project.sources) result.clips.forEach(c=>delete c.source_id);
    if (!append) manualTransitions.clear();
    const incoming=result.clips;
    if (append && incoming.some(c=>clips.some(old=>old.id===c.id)))
      throw new Error('草稿片段 ID 与已有片段冲突，请重新生成。');
    if(append && clips.length) result.cuts.push({left:clips.at(-1).id,right:incoming[0].id,override:'cut'});
    for(const row of result.cuts) manualTransitions.set(pairKey(row.left,row.right),row.override);
    clips=append?[...clips,...incoming]:incoming;
    if(result.music && !append && !readMix().music_id){project.mix=result.music;restoreMix();}
    pending=active=null;
    dirty=true;
    resetBeats();
    render();
    choose(start);
    statusText('已载入 '+incoming.length+' 段，可继续剪辑并保存。');
    paint();
  }
  $('generate').onclick=async()=>{
    if (!pid||generating||busy||!selected().length) return;
    if (active?.checked && !changeRange(true)) return;
    if (mixTransport.auditioning) preview('mix');
    const token=snapshot(), owner=pid;
    generating=true;
    pending=null;
    controls();
    statusText('正在根据选区编排草稿…');
    try {
      const draft=await post('/drafts',{schema_version:1,project_id:pid,base_revision:project.revision??0,
        assets:media(),candidates:selected().map(({checked,...c})=>c)});
      if (owner!==pid) return;
      valid(token,draft.base_revision);
      const result=loadDraft(draft,pid,project.revision??0,media());
      const proposal={draft,token};
      if (!clips.length && !readMix().music_id) await apply(proposal,false);
      else {
        proposal.review=true;
        pending=proposal;
        $('preview-draft').onclick=()=>{
          if(busy||pending!==proposal) return;
          preview('mix');
          mixTransport.previewDraft(result.clips,result.cuts);
        };
        statusText('请预览选段，并选择应用范围。');
        $('draft-items').replaceChildren(...result.clips.map((c,i)=>{
          const b=document.createElement('button');
          b.textContent='预览 '+(i+1)+' · '+c.title+' · '+time(c.start)+' – '+time(c.end);
          b.onclick=()=>{
            active=null;
            preview('source');
            playSource({...c,source_id:project.sources?c.source_id:null},'preview',1);
            $('start').value=c.start;
            $('end').value=c.end;
            refresh();
            paint();
          };
          return b;
        }));
        controls();
        $('proposed').scrollIntoView({block:'nearest'});
      }
    }catch(err){if(owner===pid)statusText(err.message+' 可重新生成。');}
    finally{if(owner===pid){generating=false;controls();}}
  };
  for(const mode of ['append','replace']) $(mode+'-draft').onclick=async()=>{
    if(!pending||busy) return;
    try {await apply(pending,mode==='append');}
    catch(err){statusText(err.message);}
  };
  $('discard-draft').onclick=()=>{if(mixTransport.auditioning) preview('mix');pending=null;controls();statusText('已保留原有剪辑。');};
  return {syncProject,openSource,get picks(){return candidates;}};
}
