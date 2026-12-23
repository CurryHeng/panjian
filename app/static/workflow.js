// Source selections are independent of the output timeline. Only apply() edits clips.
function actionLabel(c) {
  const names={sky:'Sky',layout:'Layout'};
  const action=names[c.action];
  if (action) return c.origin==='ai'&&c.possession!=='caught'&&!c.focus?'疑似 '+action:action;
  return names[c.action_hint] ? '疑似 '+names[c.action_hint] : '待确认';
}

function createWorkflow({inspect, preview, choose, showAssets, refresh, thumbnail, leavePicks}) {
  let pid, candidates=[], active, pending, searching=false, generating=false, epoch=0;
  let scanKey, exclusions=new Set(), removed=new Set();
  const sources=()=>project?.sources ?? (project ? [project] : []);
  const assetId=s=>s?.source_id ?? s?.id;
  const source=id=>sources().find(s=>assetId(s)===id);
  const videos=()=>sources().filter(s=>s.kind!=='image');
  const included=()=>videos().filter(s=>!exclusions.has(assetId(s)));
  const uncertain=c=>c.origin==='ai'&&!c.focus&&c.possession!=='caught';
  const visible=()=>candidates.filter(c=>!uncertain(c)||c.checked||$('show-uncertain-picks').checked);
  const endpoint=path=>'/api/projects/'+pid+path;
  const post=(path,data)=>api(endpoint(path),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  // Match the visible order even if the second recording is marked first.
  const selected=()=>included().flatMap(s=>candidates.filter(c=>c.asset_id===assetId(s)&&c.checked)
    .sort((a,b)=>a.source_in_ms-b.source_in_ms));
  const ms=n=>Math.round(n*1000);
  const label=actionLabel;
  const range=c=>time(c.source_in_ms/1000)+' – '+time(c.source_out_ms/1000);
  const storeKey=()=>'zhuying-picks-'+pid;
  const statusText=text=>{ $('draft-status').textContent=text; };
  function controls(){
    const count=selected().length;
    $('new-project').disabled=busy;
    $('regenerate').disabled=busy||searching||generating||!included().length;
    $('generate').disabled=busy||generating||searching||!count;
    $('generate').textContent=generating?'正在剪辑…':'自动剪辑';
    $('cancel-scan').hidden=!searching;
    $('source-range').hidden=!sourceOf();
    $('upload-audio').disabled=!project||busy;
    $('timeline').parentNode.hidden=!sourceOf();
    $('mark-tool').querySelector('.catch-builder').hidden=!sourceOf();
    $('add-pick').disabled=busy;
    $('actions').disabled=busy||searching;
    $('regenerate').textContent=searching?'正在找片…':'查找高光';
    for(const input of $('picks').querySelectorAll('button,input')) input.disabled=busy;
    $('add-pick').textContent=active?'确认选区':'加入待选';
    $('clear-focus').hidden=!active?.focus;
    $('set-focus').hidden=$('candidate-kind').hidden=!active;
    $('candidate-title').textContent=active?'候选属性':'原片选区';
    $('candidate-info').textContent=sourceOf() ? sourceOf().name+(active?' · '+(active.origin==='ai'?'AI 候选':'人工补选'):' · 用导轨标记选段'):'请先导入原片';
    $('focus-state').textContent=active?.focus?'已手动定位':active?.reviewReason??active?.evidence??'';
    $('proposed').hidden=!pending;
    $('catch-add').hidden=!!active;
    const ids=new Set(included().map(assetId));
    $('uncertain-picks').hidden=!candidates.some(c=>ids.has(c.asset_id)&&uncertain(c));
    const key=JSON.stringify([videos().map(s=>[assetId(s),s.name]),[...exclusions],busy,searching,generating]);
    if (scanKey!==key) {
      scanKey=key;
      $('scan-list').replaceChildren(...videos().map(s=>{
        const label=document.createElement('label'), input=document.createElement('input');
        input.type='checkbox';
        input.checked=!exclusions.has(assetId(s));
        input.disabled=busy||searching||generating;
        input.onchange=()=>{
          if(input.checked) exclusions.delete(assetId(s));
          else exclusions.add(assetId(s));
          paint();
          refresh();
        };
        label.append(input,s.name);
        return label;
      }));
    }
  }
  function paint() {
    controls();
    if (pid) {
      try {sessionStorage.setItem(storeKey(),JSON.stringify(candidates));}
      catch { statusText('浏览器无法暂存待选列表，刷新前请先应用并保存草稿。'); }
    }
    const visiblePicks=visible();
    document.dispatchEvent(new CustomEvent('editor:picks',{detail:visiblePicks}));
    const list=$('picks');
    list.replaceChildren();
    for (const s of included()) {
      const rows=visiblePicks.filter(c=>c.asset_id===assetId(s));
      if (!rows.length) continue;
      const heading=document.createElement('h3');
      heading.textContent=s.name;
      list.append(heading);
      for (const c of rows) {
        const row=document.createElement('div');
        row.className='pick-row';
        row.dataset.candidateId=c.id;
        const name=(c.origin==='ai'?'AI 候选':'人工补选')+' · '+label(c);
        row.innerHTML='<input type="checkbox"><button><img alt="" draggable="false"><span></span></button><button type="button" class="remove-pick">移除</button>';
        const [input,button,remove]=row.children;
        input.setAttribute('aria-label','选择 '+name+' '+range(c));
        input.checked=c.checked;
        input.disabled=busy;
        input.onchange=()=>{
          c.checked=input.checked;
          paint();
          $('picks').querySelector('[data-candidate-id="'+CSS.escape(c.id)+'"] input')?.focus({preventScroll:true});
        };
        button.setAttribute('aria-pressed',active===c);
        button.disabled=busy;
        const detail=document.createElement('small'), confidence=document.createElement('small');
        detail.textContent=range(c);
        confidence.textContent=c.focus?'已定位':c.reviewReason?'未自动定位':
          c.possession==='caught'?'AI 初筛接盘':c.origin==='ai'?'控盘待确认':'待定位';
        confidence.title=c.reviewReason??'';
        button.lastElementChild.replaceChildren(name,detail,confidence);
        thumbnail(button.firstChild,s,(c.source_in_ms+c.source_out_ms)/2000);
        button.onclick=()=>{
          openSource(s,c,c.source_in_ms/1000);
          $('picks').querySelector('[data-candidate-id="'+CSS.escape(c.id)+'"] button')?.focus({preventScroll:true});
          document.querySelector('[data-pick="'+CSS.escape(c.id)+'"]')?.scrollIntoView({block:'nearest',inline:'nearest'});
        };
        remove.setAttribute('aria-label','移除 '+name+' '+range(c));
        remove.disabled=busy||generating;
        remove.onclick=()=>removePick(c);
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
      exclusions=new Set();
      $('show-uncertain-picks').checked=false;
      active=pending=null;
      searching=generating=false;
      setWorkflowLoading();
      $('search-state').textContent='';
      statusText('');
      try {candidates=JSON.parse(readZhuyingStorage(sessionStorage,storeKey())||'[]').filter(c=>source(c.asset_id));}
      catch {candidates=[];}
      for(const c of candidates) {
        if(c.origin==='ai'&&c.possession==null) {
          c.possession='unknown';
          if(!c.focus) c.checked=false;
        }
      }
      try {removed=new Set(JSON.parse(readZhuyingStorage(sessionStorage,storeKey()+'-removed')||'[]'));}
      catch {removed=new Set();}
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
      const video=$('video'), request=previewRequest;
      const seek=()=>{if(request===previewRequest) video.currentTime=at;};
      if(video.readyState>=1) seek();
      else video.addEventListener('loadedmetadata',seek,{once:true});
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
  function addManual(s, a, b) {
    if (busy||generating||b-a<100) return;
    const c={id:crypto.randomUUID(),asset_id:assetId(s),source_in_ms:a,source_out_ms:b,
      origin:'manual',action:'unknown',checked:true};
    candidates.push(c);
    openSource(s,c,a/1000);
  }
  function trimPick(c, edge, value) {
    const key=edge==='start'?'source_in_ms':'source_out_ms';
    if (busy||generating||!candidates.includes(c)) return;
    c[key]=value;
    delete c.reviewReason;
    if (c.focus && (c.source_in_ms+140>=c.focus.impact_ms || c.source_out_ms-180<=c.focus.impact_ms))
      delete c.focus;
    openSource(source(c.asset_id),c,value/1000);
  }
  function removePick(c) {
    if (!c || generating || busy) return;
    candidates=candidates.filter(item=>item!==c);
    if(c.origin==='ai') {
      removed.add(c.id);
      try {sessionStorage.setItem(storeKey()+'-removed',JSON.stringify([...removed]));}
      catch { /* The deletion still applies to this session. */ }
    }
    if(active===c){active=null;window.clearCatchFocus();}
    paint();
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
  function searchProgress(text) {
    $('search-state').textContent=text;
    setWorkflowLoading(text);
  }
  async function search(ids) {
    if (!ids.length || searching || generating) return;
    if (!confirm('将所选视频的抽帧发送给阿里云百炼 Qwen 查找高光。继续？')) return;
    const token=++epoch;
    const url=endpoint('/catch-agent/search');
    searching=true;
    controls();
    const scope=$('actions').value;
    searchProgress('AI 正在查找高光…');
    try {
      await post('/catch-agent/search',{asset_ids:ids,kind:scope,provider:'qwen'});
      let data;
      do {
        await new Promise(resolve=>setTimeout(resolve,850));
        if(token!==epoch) return;
        data=await api(url);
        if(token!==epoch) return;
        if(data.asset_index) searchProgress(`AI 选片 · 正在分析第 ${data.asset_index}/${data.asset_count} 个视频 · 分段进度 ${data.asset_done}/${data.asset_total}`);
      } while(data.status==='running');
      if(data.status==='failed') throw new Error(data.error);
      const keep=new Map(candidates.map(c=>[c.id,c]));
      const found=[];
      for (const item of data.candidates) {
        const s=source(item.asset_id);
        if(!s||!ids.includes(item.asset_id)) continue;
        const c={id:item.asset_id+':'+item.kind+':'+item.contact_ms,asset_id:item.asset_id,
          source_in_ms:item.start_ms,source_out_ms:item.end_ms,origin:'ai',action:item.kind,
          hint_ms:item.contact_ms,evidence:item.evidence,possession:item.possession,
          checked:item.possession==='caught'};
        if(removed.has(c.id) || c.source_in_ms<0 || c.source_out_ms<=c.source_in_ms ||
           c.source_out_ms>ms(s.duration)) continue;
        const old=keep.get(c.id);
        if(old){
          old.possession=c.possession;
          old.evidence=c.evidence;
        }
        found.push(old??c);
      }
      const incomplete=data.status==='cancelled'||data.failures.length;
      candidates=candidates.filter(c=>c.origin==='manual'||!ids.includes(c.asset_id)||
        (incomplete&&!found.some(item=>item.id===c.id)));
      candidates.push(...found);
      if (!candidates.includes(active)) active=null;
      $('search-state').textContent=data.status==='cancelled'?'扫描已停止，已保留结果。':
        data.failures.length?'部分画面分析失败。'+data.failures[0].error:
        found.length?'':'暂无匹配片段，可在人工轨补选。';
      if(data.status==='completed'&&!data.failures.length&&found.length&&!found.some(c=>c.checked))
        $('search-state').textContent='找到待确认动作。可打开「显示待确认」查看，或在人工轨补选。';
      paint();
    } catch(err) {
      if(token===epoch) $('search-state').textContent=err.message+' · 请在待选页重试';
    } finally { if(token===epoch){ searching=false; setWorkflowLoading(); controls(); } }
  }
  $('regenerate').onclick=()=>search(included().map(assetId));
  $('show-uncertain-picks').onchange=paint;
  $('cancel-scan').onclick=async()=>{
    try {await post('/catch-agent/cancel',{});}
    catch(err){$('search-state').textContent=err.message;}
  };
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
  const submitted=()=>selected().map(({id,asset_id,source_in_ms,source_out_ms,origin,action,focus,hint_ms})=>
    ({id,asset_id,source_in_ms,source_out_ms,origin,action,focus,hint_ms}));
  const snapshot=()=>JSON.stringify([pid,project.revision??0,clips,manualSelections(),readMix(),submitted()]);
  const media=()=>[...sources().map(s=>({id:assetId(s),kind:'video',duration_ms:ms(s.duration)})),
    ...projectMusicTracks().map(s=>({id:s.id,kind:'audio',duration_ms:ms(s.duration)}))];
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
    for(const row of result.cuts) manualTransitions.set(pairKey(row.left,row.right),{override:row.override});
    clips=append?[...clips,...incoming]:incoming;
    if(result.music && !append && !readMix().music_id){project.mix=result.music;restoreMix();}
    pending=active=null;
    dirty=true;
    resetBeats();
    render();
    leavePicks();
    choose(start);
    if(draft.results?.some(row=>row.status==='needs_location'))
      notice('所有已选片段已入轨。部分片段定位证据不足，保留原速和原构图。');
    paint();
  }
  $('generate').onclick=async()=>{
    if (!pid||generating||busy||!selected().length) return;
    if (active?.checked && !changeRange(true)) return;
    if (!confirm('将已选片段的抽帧发送给阿里云百炼 Qwen 定位接盘人，用于推进和慢放。所有已选片段都会入轨。继续？')) return;
    if (mixTransport.auditioning) preview('mix');
    const token=snapshot(), owner=epoch;
    generating=true;
    pending=null;
    controls();
    statusText('正在定位接盘动作并编排已选片段…');
    setWorkflowLoading('正在生成集锦草稿…');
    try {
      const draft=await post('/drafts',{schema_version:1,project_id:pid,base_revision:project.revision??0,
        provider:'qwen',candidates:submitted()});
      if (owner!==epoch) return;
      valid(token,draft.base_revision);
      for(const result of draft.results) {
        const candidate=candidates.find(c=>c.id===result.candidate_id);
        if(!candidate)continue;
        if(result.status==='needs_location') candidate.reviewReason=result.reason;
        else delete candidate.reviewReason;
      }
      paint();
      if(!draft.timeline.tracks.some(track=>track.clips.length)) {
        statusText('未生成有效时间轴，请检查选区后重试。');
        return;
      }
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
    }catch(err){if(owner===epoch)statusText(err.message+' 可重新生成。');}
    finally{if(owner===epoch){generating=false;setWorkflowLoading();controls();}}
  };
  for(const mode of ['append','replace']) $(mode+'-draft').onclick=async()=>{
    if(!pending||busy) return;
    try {await apply(pending,mode==='append');}
    catch(err){statusText(err.message);}
  };
  $('discard-draft').onclick=()=>{if(mixTransport.auditioning) preview('mix');pending=null;controls();statusText('已保留原有剪辑。');};
  return {syncProject,openSource,addManual,trimPick,removePick,included,
    get active(){return active;},get picks(){return visible();},get generating(){return generating;}};
}
