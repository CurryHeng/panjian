// Source time and output time advance together only when trimming the left edge.
function editMusicClip(clip, mode, delta, sourceDuration, loop=false) {
  const ms = seconds => Math.round(seconds*1000);
  const offset = ms(clip.timeline_start), start = ms(clip.start), length = ms(clip.duration);
  const min = Math.min(100,length), shift = ms(delta), source=ms(sourceDuration);
  if (mode==='left') {
    const change = Math.max(loop ? -offset : Math.max(-start,-offset),Math.min(length-min,shift));
    const point = loop ? ((start+change)%source+source)%source : start+change;
    return {timeline_start:(offset+change)/1000,start:point/1000,duration:(length-change)/1000};
  }
  if (mode==='right') {
    return {...clip,duration:Math.max(min,Math.min(loop ? Infinity : source-start,length+shift))/1000};
  }
  return {...clip,timeline_start:Math.max(0,offset+shift)/1000};
}

function setupMusicClip({span,open,playhead}) {
  const button=$('soundtrack'), canvas=$('music-wave'), caption=$('music-caption');
  const rail=$('rail'), scroll=$('rail-scroll');
  let track, clip, drag, wave, lastWave, loop, suppressClick=false;

  function drawWave() {
    if (!wave || !clip || !button.clientWidth) return;
    const width=Math.min(8192,button.clientWidth);
    const key=[width,clip.start,clip.duration,loop].join('/');
    if (lastWave===key) return;
    lastWave=key;
    canvas.width=width;
    canvas.height=48;
    const context=canvas.getContext('2d');
    context.fillStyle=getComputedStyle(canvas).color;
    const {peaks,step}=wave;
    const stride=clip.duration/width;
    // Limit work per pixel even for long, repeated loops on a zoomed-out rail.
    const samples=Math.min(64,Math.ceil(stride/step));
    for (let x=0;x<width;x++) {
      const at=clip.start+x*stride;
      let peak=0;
      for (let i=0;i<samples;i++) {
        const t=at+stride*i/samples;
        peak=Math.max(peak,peaks[Math.floor((loop ? t%track.duration : t)/step)]??0);
      }
      const height=Math.max(1,Math.round(46*Math.sqrt(peak)));
      context.fillRect(x,(48-height)/2,1,height);
    }
  }
  new ResizeObserver(drawWave).observe(button);

  function paint(value) {
    clip=value;
    const placed=track && clip && clip.duration>0 && span()>0;
    button.classList.toggle('filled',!!placed);
    button.style.left=placed ? 100*clip.timeline_start/span()+'%' : '';
    button.style.width=placed ? 100*clip.duration/span()+'%' : '';
    const label=track ? track.name+' · '+time(clip.duration) : '';
    caption.textContent=label;
    button.setAttribute('aria-label',track ? '配乐 '+label : '添加配乐');
    button.title=track ? '拖动移动，拖动两侧修剪 · '+label : '添加配乐';
    if (placed) drawWave();
  }
  function render(mix,selected) {
    if (drag) return;
    if (track?.id!==selected?.id) {
      wave=lastWave=null;
      canvas.width=0;
      if (selected) api('/api/music/'+selected.id+'/waveform').then(data=>{
        if (track?.id===selected.id) { wave=data; drawWave(); }
      }).catch(()=>{ /* A missing waveform must not block editing. */ });
    }
    track=selected;
    loop=mix.loop;
    const offset=Math.max(0,mix.timeline_start||0);
    paint(track ? {timeline_start:offset,start:mix.start,duration:Math.max(0,mix.duration)} : null);
  }
  button.onclick=event=>{
    if (!busy && (!suppressClick || !event.detail)) open();
    suppressClick=false;
  };
  button.onpointerdown=event=>{
    suppressClick=false;
    if (!event.isPrimary || busy || event.button!==0 || !clip?.duration || !span()) return;
    drag={id:event.pointerId,x:event.clientX,scroll:scroll.scrollLeft,scale:span()/rail.offsetWidth,
      mode:event.target.dataset.trim||'move',clip,project,position:playhead()};
    button.setPointerCapture(event.pointerId);
  };
  button.onpointermove=event=>{
    if (!drag || event.pointerId!==drag.id || busy) return;
    const dx=event.clientX-drag.x+scroll.scrollLeft-drag.scroll;
    if (!drag.moved && Math.abs(dx)<3) return;
    if (!drag.moved) {
      mixTransport.pause();
      $('music-preview').pause();
      button.classList.add('dragging');
      drag.moved=true;
    }
    paint(editMusicClip(drag.clip,drag.mode,dx*drag.scale,track.duration,loop));
    caption.textContent=time(clip.timeline_start)+' – '+time(clip.timeline_start+clip.duration)+' · '+track.name;
  };
  function finish(event) {
    if (!drag || event.pointerId!==drag.id) return;
    const edit=drag;
    drag=null;
    button.classList.remove('dragging');
    if (!edit.moved) return;
    suppressClick=true;
    if (event.type==='pointerup' && !busy && project===edit.project && $('music-select').value===track.id) {
      $('music-offset').value=clip.timeline_start;
      $('music-start').value=clip.start;
      $('music-length').value=clip.duration;
      $('music-length').dispatchEvent(new Event('input',{bubbles:true}));
      seekMusic();
      if (edit.position!==null) mixTransport.seek(edit.position);
    } else status();
  }
  button.onpointerup=button.onpointercancel=button.onlostpointercapture=finish;
  return render;
}
if (typeof module!=='undefined') module.exports={editMusicClip};
