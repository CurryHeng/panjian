// Controls are adapters for the same clip, transition and music fields used by export.
function setupStudio({index,choose,inspect,renderAudio,speedTime,updateSpeed}) {
  const icons={
    split:['分割','M9 4H4V20H9M15 4H20V20H15M12 2V22'],
    snapshot:['截取当前画面 PNG','M3 7H7L9 4H15L17 7H21V20H3ZM16 13A4 4 0 1 1 8 13A4 4 0 1 1 16 13'],
    erase:['删除选中片段','M3 6H21M9 6V3H15V6M6 6L7 21H17L18 6M10 10V17M14 10V17'],
    'ai-marks':['打开或关闭 AI 预选','M10 3Q10 12 2 13Q10 14 10 22Q11 14 19 13Q11 12 10 3ZM18 2V8M15 5H21'],
    bookmark:['标记起点，再次点击将区间加入成片','M6 3H18V21L12 16L6 21Z'],
    'insert-file':['添加视频到成片','M4 4H20V20H4ZM7 12H17M12 7V17'],
    'fit-track':['适应全轨','M3 5V19M21 5V19M6 12H18M9 9L6 12L9 15M15 9L18 12L15 15'],
    magnify:['放大指针附近的时间轴','M17 10A7 7 0 1 1 3 10A7 7 0 1 1 17 10M15 15L21 21M7 10H13M10 7V13'],
    'expand-view':['切换全屏','M3 9V3H9M15 3H21V9M21 15V21H15M9 21H3V15']
  };
  for(const [id,[label,d]] of Object.entries(icons)){
    $(id).innerHTML='<svg class="line-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="'+d+'"/></svg>';
    $(id).title=label;
    $(id).setAttribute('aria-label',label);
  }
  const viewer=document.querySelector('.viewer');
  $('screen-scale').onchange=()=>viewer.style.setProperty('--scale',$('screen-scale').value);
  $('expand-view').onclick=async()=>{
    try {if(document.fullscreenElement) await document.exitFullscreen(); else await viewer.requestFullscreen();}
    catch {notice('浏览器未允许全屏显示',true);}
  };
  $('snapshot').onclick=async()=>{
    const media=!$('mix-view').hidden ? mixTransport.element : !$('quality-view').hidden ? $('quality-video') : $('video');
    media.pause();
    if(media===mixTransport.element) mixTransport.pause();
    if(media.seeking) await new Promise(resolve=>{
      const done=()=>{clearTimeout(timer);media.removeEventListener('seeked',done);resolve();};
      const timer=setTimeout(done,2500);
      media.addEventListener('seeked',done);
    });
    if(media.seeking||media.readyState<2) return notice('请先定位到有效画面',true);
    const frame=media===mixTransport.element&&!$('mix-crop').hidden ? $('mix-crop') : media;
    const canvas=document.createElement('canvas');
    canvas.width=media.videoWidth;
    canvas.height=media.videoHeight;
    canvas.getContext('2d').drawImage(frame,0,0,canvas.width,canvas.height);
    const link=document.createElement('a');
    link.download='逐影-'+media.currentTime.toFixed(3)+'s.png';
    canvas.toBlob(blob=>{
      if(!blob) return notice('截取失败，请重新定位',true);
      link.href=URL.createObjectURL(blob);
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    });
  };
  $('erase').onclick=()=>{
    const i=index();
    if(i<0||busy)return;
    document.querySelectorAll('#clips .clip')[i].querySelector('[data-action=delete]').click();
    if(clips.length) choose(Math.min(i,clips.length-1));
  };
  const presets=$('presets');
  function showTab(tab) {
    for(const b of document.querySelectorAll('.library-tabs button')) b.setAttribute('aria-pressed',b.id==='show-'+tab);
    $('picked-panel').hidden=$('asset-panel').hidden=true;
    $('audio-panel').hidden=!['music','audio'].includes(tab);
    presets.hidden=!$('audio-panel').hidden;
    if(!presets.hidden) drawPresets();
    else {
      $('upload-audio').hidden=tab==='music';
      inspect('music');
      renderAudio();
    }
  }
  for(const tab of ['cuts','speed','music','audio']) $('show-'+tab).onclick=()=>showTab(tab);
  function drawPresets(){
    const speed=$('show-speed').getAttribute('aria-pressed')==='true';
    const i=index(),c=clips[i],row=transitionRows()[i];
    const choices=speed ? [.5,.75,1,1.25,1.5,2].map(n=>[String(n),n+'×']) : Object.entries({'':'自动',...effectLabels});
    presets.replaceChildren();
    const p=document.createElement('p');
    p.textContent=!c?'请选择成片片段':speed?'片段 '+(i+1)+' · 播放速度':row?'片段 '+(i+1)+' → '+(i+2):'请选择有下一段的片段';
    presets.append(p);
    for(const [value,name] of choices){
      const btn=document.createElement('button');
      btn.disabled=busy||!c||(!speed&&!row);
      btn.setAttribute('aria-pressed',!!c&&(speed?(c.speed??1)===Number(value):!!row&&(row.override??'')===value));
      btn.textContent=name;
      btn.onclick=()=>{
        const input=document.querySelectorAll(speed?'#clips [data-key=speed]':'#clips .transition-control select')[i];
        input.value=value;
        if(speed) input.dispatchEvent(new Event('input',{bubbles:true}));
        input.dispatchEvent(new Event('change',{bubbles:true}));
        choose(i,!speed);
        drawPresets();
      };
      presets.append(btn);
    }
    if(speed && c) {
      const segments=document.createElement('button');
      segments.textContent='分段变速';
      segments.disabled=busy;
      segments.onclick=()=>{
        document.querySelector('[data-tool=shot]').click();
        $('speed-sections').scrollIntoView({block:'nearest'});
      };
      presets.append(segments);
    }
  }
  function drawSpeed(){
    const panel=$('speed-sections'), c=clips[index()];
    panel.replaceChildren();
    panel.hidden=!c;
    if(!c) return;
    const base=c.speed??1;
    const current=c.catch_highlight?catchSpeedPlan(c):c.speed_plan;
    const plan=current?.length?current:[{start:c.start,end:c.end,speed:1}];
    const apply=sections=>{
      if(busy) return;
      if(c.catch_highlight) {
        c.focus_highlight=c.catch_highlight;
        delete c.catch_highlight;
      }
      c.speed_plan=sections.map(section=>({...section,source:'manual',reason:''}));
      updateSpeed();
    };
    const split=document.createElement('button');
    split.type='button';
    split.textContent='在播放头处分段';
    split.disabled=busy||plan.length>=64;
    split.onclick=()=>{
      const at=Math.round(speedTime()*1000)/1000;
      const i=plan.findIndex(s=>at-s.start>=.05&&s.end-at>=.05);
      if(i<0) return notice('请将播放头放在当前片段内部，距分段边界至少 0.05 秒。',true);
      const section=plan[i];
      apply([...plan.slice(0,i),{...section,end:at},{...section,start:at},...plan.slice(i+1)]);
    };
    const title=document.createElement('h3');
    title.textContent='分段变速';
    panel.append(title,split);
    plan.forEach((section,i)=>{
      const row=document.createElement('div'), label=document.createElement('label'), input=document.createElement('input');
      input.type='number';
      input.setAttribute('aria-label','速度段 '+(i+1)+' 的倍速');
      input.min=.3*base;
      input.max=2*base;
      input.step='any';
      input.value=Number((section.speed*base).toFixed(4));
      input.disabled=busy;
      input.onchange=()=>{
        if(!input.checkValidity()||!Number.isFinite(input.valueAsNumber)) {
          input.reportValidity();
          input.value=Number((section.speed*base).toFixed(4));
          return;
        }
        apply(plan.map((s,j)=>j===i?{...s,speed:Math.min(2,Math.max(.3,input.valueAsNumber/base))}:s));
      };
      label.append(section.start.toFixed(2)+'–'+section.end.toFixed(2)+' 秒',input,'×');
      row.append(label);
      if(i>0) {
        const merge=document.createElement('button');
        merge.type='button';
        merge.textContent='并入前段';
        merge.disabled=busy;
        merge.onclick=()=>apply([...plan.slice(0,i-1),{...plan[i-1],end:section.end},...plan.slice(i+1)]);
        row.append(merge);
      }
      panel.append(row);
    });
  }
  function describe(){
    const src=sourceOf();
    $('video-specs').replaceChildren();
    if(src) for(const [label,value] of [['素材',src.name],['分辨率',src.width+' × '+src.height],['时长',time(src.duration)],['文件大小',(src.bytes/1048576).toFixed(1)+' MB']]){
      const dt=document.createElement('dt'),dd=document.createElement('dd');
      dt.textContent=label;dd.textContent=value;
      $('video-specs').append(dt,dd);
    }
    $('idea-summary').textContent='';
    $('idea-list').replaceChildren();
    for(const [i,c] of clips.entries()){
      if(!c.notes||!/(Agent 候选|人工补选)/.test(c.notes)) continue;
      const btn=document.createElement('button'),sub=document.createElement('small');
      btn.textContent=c.title;
      sub.textContent=c.notes;
      btn.append(sub);
      btn.onclick=()=>choose(i);
      $('idea-list').append(btn);
    }
    if(!presets.hidden)drawPresets();
    drawSpeed();
  }
  return describe;
}
