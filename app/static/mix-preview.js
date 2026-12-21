/* Independent preview transport; existing source editing and export remain intact. */
(() => {
  'use strict';
  const getCatchPlan = typeof module !== 'undefined' && module.exports
    ? require('./catch-highlight.js').catchSpeedPlan : catchSpeedPlan;
  function planClips(items, transitions = []) {
    let cursor = 0;
    return items.map((c,i) => {
      const speed = c.speed ?? 1;
      if (![c.start,c.end,speed].every(Number.isFinite) || c.start < 0 || c.end <= c.start || speed < 0.5 || speed > 2) throw new Error('请先修正片段范围和速度');
      cursor -= transitions[i-1]?.duration || 0;
      const speedPlan = c.catch_highlight ? getCatchPlan(c) : c.speed_plan;
      if (c.catch_highlight && !speedPlan.length) throw new Error('触盘前后各需保留至少 0.5 秒');
      const sections = speedPlan?.length ? speedPlan.map(s => ({...s,speed:s.speed*speed})) : [{start:c.start,end:c.end,speed}];
      let sourceCursor = c.start;
      for (const section of sections) {
        if (![section.start,section.end,section.speed].every(Number.isFinite) || Math.abs(section.start-sourceCursor)>0.00001 || section.end<=section.start || section.end>c.end+0.00001 || section.speed<0.15 || section.speed>4) throw new Error('分段变速计划无效，请重新生成或调整片段');
        section.outputStart = cursor;
        cursor += (section.end-section.start)/section.speed;
        section.outputEnd = cursor; sourceCursor=section.end;
      }
      if (Math.abs(sourceCursor-c.end)>0.00001) throw new Error('分段变速未完整覆盖片段');
      const row = {...c, speed, sections, outputStart:sections[0].outputStart};
      return {...row, outputEnd:cursor};
    });
  }
  function locate(plan, seconds) {
    const total = plan.at(-1)?.outputEnd || 0;
    const position = Math.max(0,Math.min(total,seconds));
    const index = Math.max(0,plan.findIndex((c,i) => position < c.outputEnd || i === plan.length-1));
    const clip = plan[index];
    if (!clip) return null;
    const section = clip.sections?.find((s,i) => position<s.outputEnd || i===clip.sections.length-1);
    return {index,position,source:section ? section.start+(position-section.outputStart)*section.speed : clip.start+(position-clip.outputStart)*clip.speed};
  }
  function musicPosition(seconds, start, duration) { return (start+seconds)%duration; }
  function musicGain(seconds,total,mix) {
    const offset = mix.timeline_start ?? 0;
    total = Math.min(total-offset,mix.duration ?? total);
    seconds -= offset;
    if (seconds < 0 || seconds >= total) return 0;
    const fadeIn = Math.min(mix.fade_in,total/2), fadeOut = Math.min(mix.fade_out,total/2);
    return mix.music_volume * Math.max(0,Math.min(1,fadeIn ? seconds/fadeIn : 1,fadeOut ? (total-seconds)/fadeOut : 1));
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {planClips,locate,musicPosition,musicGain}; return;
  }
  function sectionAt(c,seconds) { return c.sections.find((s,i) => seconds<s.outputEnd || i===c.sections.length-1); }
  const primary = $('mix-video'), audio = $('mix-audio'), slider = $('mix-position');
  const secondary = document.createElement('video');
  secondary.preload = 'auto'; secondary.playsInline = true;
  secondary.className = 'mix-buffer'; secondary.hidden = true;
  primary.after(secondary);
  let video = primary, warm = null;
  const canvas = $('mix-crop'), context = canvas.getContext('2d');
  let plan = [], mix = null, track = null, key = '', active = false, changing = false;
  let position = 0, index = 0, controller = null, frame = 0, lastSync = 0;
  let audition = false;
  const total = () => plan.at(-1)?.outputEnd || 0;
  function drawCatch(clip) {
    const highlight = clip?.catch_highlight || clip?.focus_highlight;
    if (!highlight || video.readyState < 2) {
      canvas.hidden = true;
      return;
    }
    const width = video.videoWidth, height = video.videoHeight;
    const outWidth = width, outHeight = height;
    if (canvas.width !== outWidth || canvas.height !== outHeight) {
      canvas.width = outWidth;
      canvas.height = outHeight;
    }
    const {x, y, size} = catchFraming(highlight, video.currentTime);
    context.drawImage(video, x * width, y * height, size * width, size * height, 0, 0, outWidth, outHeight);
    canvas.hidden = false;
  }
  const editKey = () => JSON.stringify([project?.id,clips,manualSelections(),readMix()]);
  function clock() {
    slider.value = position;
    slider.dispatchEvent(new CustomEvent('mixclock', {detail:{position, active, audition}}));
    $('mix-clock').textContent = `${time(position)} / ${time(total())}`;
  }
  function playingMessage() {
    const overlap = plan.some((clip, i) => i > 0 && clip.outputStart < plan[i - 1].outputEnd);
    return `正在预览第 ${index + 1} / ${plan.length} 段${overlap ? ' · 完整转场见成片预览' : ''}`;
  }
  function controls() {
    const available = Boolean(project && clips.length && !busy);
    $('mix-play').disabled = !available;
    $('mix-stop').disabled = !available;
    slider.disabled = !available || !plan.length;
  }
  function pause(message) {
    active = false; changing = false; controller?.abort(); controller = null;
    warm?.controller.abort(); warm = null;
    cancelAnimationFrame(frame); video.pause(); audio.pause(); controls(); clock();
    if (message) $('mix-state').textContent = message;
  }
  function reset(message) {
    pause(message); audition=false; position = 0; plan = []; key = ''; slider.max = 0; drawCatch(null); clock(); controls();
  }
  function fail(error) {
    if (error.name === 'AbortError') return;
    pause(`预览未能播放：${error.message}。可重试或生成成片查看。`);
  }
  function waitFor(media, event, signal, done) {
    if (done()) return Promise.resolve();
    return new Promise((resolve,reject) => {
      const finish = error => {
        clearTimeout(timeout); media.removeEventListener(event,check); media.removeEventListener('error',broken); signal.removeEventListener('abort',aborted);
        error ? reject(error) : resolve();
      };
      const check = () => { if (done()) finish(); };
      const broken = () => finish(new Error('浏览器无法读取该素材编码'));
      const aborted = () => finish(new DOMException('取消预览','AbortError'));
      const timeout = setTimeout(() => finish(new Error('素材载入超时')),15000);
      media.addEventListener(event,check); media.addEventListener('error',broken); signal.addEventListener('abort',aborted,{once:true});
      if (signal.aborted) aborted();
    });
  }
  async function seek(media, seconds, signal) {
    await waitFor(media,'loadedmetadata',signal,() => media.readyState >= 1);
    if (signal.aborted) throw new DOMException('取消预览','AbortError');
    if (Math.abs(media.currentTime-seconds) > 0.015) media.currentTime = seconds;
    await waitFor(media,'seeked',signal,() => !media.seeking);
    await waitFor(media,'canplay',signal,() => media.readyState >= 3);
  }
  function loadSource(media, url) {
    if (media.getAttribute('src') !== url) { media.src = url; media.load(); }
  }
  function preloadNext() {
    warm?.controller.abort();
    warm = null;
    const next = plan[index+1];
    if (!next) return;
    const media = video===primary ? secondary : primary;
    const target = locate(plan,plan[index].outputEnd);
    const controller = new AbortController();
    media.pause();
    loadSource(media,sourceUrl(next));
    const request = {media, target, controller, ready:false};
    warm = request;
    seek(media,target.source,controller.signal).then(()=>{request.ready=true;}).catch(()=>{});
  }
  function handoff() {
    const next = warm;
    if (!next?.ready || next.target.index!==index+1 || next.media.readyState<3) return false;
    const outgoing = video;
    video = next.media;
    index = next.target.index;
    position = next.target.position;
    outgoing.pause();
    video.playbackRate = sectionAt(plan[index],position).speed;
    video.preservesPitch = true;
    gains();
    video.hidden = false;
    outgoing.hidden = true;
    drawCatch(plan[index]);
    clock();
    const current = controller;
    video.play().catch(error=>{if(active&&controller===current) fail(error);});
    $('mix-state').textContent = playingMessage();
    preloadNext();
    return true;
  }
  function gains() {
    video.volume = (plan[index]?.gain ?? 1) * (mix.music_id ? mix.original_volume : 1);
    audio.volume = mix.music_id ? musicGain(position,total(),mix) : 0;
  }
  function insideMusic() {
    const local = position - (mix.timeline_start ?? 0);
    return track && local >= 0 && local < (mix.duration ?? Infinity);
  }
  function musicTime() {
    const local = Math.max(0,position-(mix.timeline_start ?? 0));
    return mix.loop ? musicPosition(local,mix.start,track.duration)
      : mix.start + Math.min(local,mix.duration);
  }
  function syncMusic() {
    if (!insideMusic()) {
      if (!audio.paused) audio.pause();
    } else if (audio.paused && !audio.ended) {
      audio.currentTime = musicTime();
      const current = controller;
      audio.play().catch(error => { if (active && controller === current && insideMusic()) fail(error); });
    }
  }
  async function move(seconds, play) {
    controller?.abort(); controller = new AbortController();
    warm?.controller.abort(); warm = null;
    const signal = controller.signal;
    changing = true; video.pause(); audio.pause();
    const target = locate(plan,seconds);
    if (!target) return;
    position = target.position; index = target.index; clock(); gains();
    const source = sourceUrl(plan[index]);
    loadSource(video,source);
    video.playbackRate = sectionAt(plan[index],position).speed; video.preservesPitch = true;
    try {
      const seeks = [seek(video,target.source,signal)];
      if (track && (mix.duration == null || position < mix.timeline_start + mix.duration))
        seeks.push(seek(audio,musicTime(),signal));
      await Promise.all(seeks);
      if (signal.aborted) return;
      drawCatch(plan[index]);
      changing = false;
      if (play && active) {
        await Promise.all([video.play(),...(insideMusic() ? [audio.play()] : [])]);
        if (signal.aborted) return;
        if (!active) { video.pause(); audio.pause(); return; }
        $('mix-state').textContent = playingMessage();
        preloadNext();
        frame = requestAnimationFrame(tick);
      }
    } catch (error) { if (!signal.aborted) fail(error); }
  }
  function tick(now) {
    if (!active || changing) return;
    if (busy || key !== editKey()) { reset('设置已变化，请重新播放混剪预览。'); return; }
    const c = plan[index];
    const section = c.sections.find((s,i) => video.currentTime<s.end || i===c.sections.length-1);
    video.playbackRate=section.speed;
    drawCatch(c);
    position = section.outputStart+(video.currentTime-section.start)/section.speed;
    position = Math.max(c.outputStart,Math.min(c.outputEnd,position));
    clock(); gains();
    if (video.currentTime >= c.end-0.01 || video.ended) {
      if (index === plan.length-1) { position = total(); pause('预览结束。可回到开头或调整设置后重播。'); }
      else if (handoff()) frame = requestAnimationFrame(tick);
      else move(c.outputEnd,true);
      return;
    }
    if (track && !video.paused && video.readyState >= 3) syncMusic();
    if (insideMusic() && now-lastSync > 250 && !video.paused && video.readyState >= 3 && !audio.seeking) {
      lastSync = now;
      const expected = musicTime();
      const delta = Math.abs(audio.currentTime-expected);
      if (Math.min(delta,Math.abs(track.duration-delta)) > 0.15) audio.currentTime = expected;
    }
    frame = requestAnimationFrame(tick);
  }
  function prepare() {
    validateMusicFields();
    if (clips.some(c => !validRange(c.start,c.end,c))) throw new Error('请先修正片段范围');
    audition=false; plan = planClips(clips,transitionRows()); mix = readMix();
    track = mix.music_id ? musicTracks.find(t => t.id === mix.music_id) : null;
    const nextKey = editKey();
    if (key !== nextKey) position = 0;
    key = nextKey; slider.max = total();
    if (track && audio.getAttribute('src') !== track.url) audio.src = track.url;
    audio.loop = mix.loop; audio.playbackRate = 1;
    controls(); clock();
  }
  // Both the filmstrip and the preview slider use this transport and its overlap rules.
  window.mixTransport = {
    locate,
    get element() { return video; },
    plan: () => planClips(clips, transitionRows()),
    pause: () => pause('预览已暂停。'),
    get auditioning() { return audition; },
    previewDraft(items, transitions) {
      const proposed = planClips(items, transitions);
      pause();
      audition = true;
      key = editKey();
      plan = proposed;
      mix = readMix();
      track = mix.music_id ? musicTracks.find(t=>t.id===mix.music_id) : null;
      if (track) { audio.src=track.url; audio.loop=mix.loop; }
      slider.max = total();
      position = 0;
      $('mix-play').click();
    },
    seek(seconds) {
      if (busy || !clips.length) return;
      try {
        prepare();
        pause('已定位，点击播放混剪继续。');
        move(seconds, false);
      } catch (error) { fail(error); }
    }
  };
  $('mix-play').onclick = () => {
    if (active) { pause('预览已暂停。继续播放将从当前位置开始。'); return; }
    try {
      if (!audition) prepare();
      if (!plan.length) return;
      $('video').pause(); $('music-preview').pause(); $('result').pause(); previewEnd = null;
      if (position >= total()-0.01) position = 0;
      active = true; controls(); $('mix-state').textContent = '正在准备混剪预览…'; move(position,true);
    } catch (error) { fail(error); }
  };
  $('mix-stop').onclick = () => { pause('已回到开头。'); position = 0; clock(); if (plan.length) move(0,false); };
  slider.addEventListener('input',() => { const target = Number(slider.value); pause('已定位，点击播放混剪继续。'); move(target,false); });
  // Pause BGM while video buffers; resume at the picture position after recovery.
  for (const media of [primary,secondary]) {
    media.addEventListener('waiting',() => {
      if (media===video && active) { audio.pause(); if (!changing) $('mix-state').textContent = '画面缓冲中，配乐已同步暂停…'; }
    });
    media.addEventListener('playing',() => {
      if (media!==video || !active || changing) return;
      $('mix-state').textContent = playingMessage();
      if (track) syncMusic();
    });
  }
  for (const media of [primary,secondary,audio]) media.addEventListener('error',() => {
    if (active && (media===video || media===audio)) fail(new Error('浏览器无法读取媒体'));
  });
  // Stop competing players and edits without changing the original editor handlers.
  for (const media of [$('video'),$('music-preview'),$('result'),$('quality-video')]) media.addEventListener('play',() => { if (active) pause('已切换到其他播放器，混剪预览暂停。'); });
  document.addEventListener('input',event => {
    if (event.target === slider) return;
    if (event.target.closest('#clips, #mix-fields, #mix-volume') || event.target.id === 'music-select') reset('设置已变化，请重新播放混剪预览。');
  });
  document.addEventListener('click',event => {
    if (event.target.closest('[data-action], #beat-apply, #beat-undo, #music-mark, #add')) reset('选段或设置已变化，请重新播放混剪预览。');
  },true);
  new MutationObserver(() => {
    if ((active || plan.length) && (busy || key !== editKey())) reset('选段或设置已变化，请重新播放混剪预览。');
    controls();
  }).observe($('save'),{attributes:true,attributeFilter:['disabled']});
  document.addEventListener('visibilitychange',() => { if (document.hidden && active) pause('切到后台，预览已暂停。'); });
  window.addEventListener('pagehide',() => pause());
  function refreshRampEditor() {
    document.querySelectorAll('.clip').forEach((card,i) => {
      const clip=clips[i]; if (!clip) return;
      if (clips[i + 1]?.catch_highlight || clips[i + 1]?.focus_highlight) card.querySelector('[data-action=merge]').disabled = true;
      if (!clip.speed_plan?.length && !clip.catch_highlight && !clip.focus_highlight) return;
      if (clip.catch_highlight) {
        for (const key of ['start', 'end']) card.querySelector(`[data-key=${key}]`).disabled = true;
      }
      for (const action of ['extend','merge']) {
        const button=card.querySelector(`[data-action=${action}]`);
        button.disabled=true; button.title='先恢复整段速度，再修改或合并回合范围';
      }
      if (!card.querySelector('.reset-speed-plan')) {
        const button=document.createElement('button');button.type='button';button.className='reset-speed-plan';
        button.textContent = clip.catch_highlight || clip.focus_highlight ? '移除推进慢放' : '恢复整段速度';
        button.disabled=busy;
        button.onclick=() => {
          delete clip.speed_plan;
          delete clip.catch_highlight;
          delete clip.focus_highlight;
          dirty=true;
          reset('效果已移除，请重新预览。');
          render();
        };
        card.querySelector('.clip-actions').append(button);
      }
      card.querySelector('.reset-speed-plan').disabled=busy;
    });
  }
  new MutationObserver(refreshRampEditor).observe($('clips'),{childList:true,subtree:true});
  document.addEventListener('editor:change', refreshRampEditor);
  refreshRampEditor();
  controls();
})();
