/* Independent preview transport; existing source editing and export remain intact. */
(() => {
  'use strict';
  function planClips(items, transitions = []) {
    let cursor = 0;
    return items.map((c,i) => {
      const speed = c.speed ?? 1;
      if (![c.start,c.end,speed].every(Number.isFinite) || c.start < 0 || c.end <= c.start || speed < 0.5 || speed > 2) throw new Error('请先修正片段范围和速度');
      cursor -= transitions[i-1]?.duration || 0;
      const row = {...c, speed, outputStart:cursor};
      cursor += (c.end-c.start)/speed;
      return {...row, outputEnd:cursor};
    });
  }
  function locate(plan, seconds) {
    const total = plan.at(-1)?.outputEnd || 0;
    const position = Math.max(0,Math.min(total,seconds));
    const index = Math.max(0,plan.findIndex((c,i) => position < c.outputEnd || i === plan.length-1));
    const clip = plan[index];
    return clip ? {index, position, source:clip.start+(position-clip.outputStart)*clip.speed} : null;
  }
  function musicPosition(seconds, start, duration) { return (start+seconds)%duration; }
  function musicGain(seconds,total,mix) {
    const fadeIn = Math.min(mix.fade_in,total/2), fadeOut = Math.min(mix.fade_out,total/2);
    return mix.music_volume * Math.max(0,Math.min(1,fadeIn ? seconds/fadeIn : 1,fadeOut ? (total-seconds)/fadeOut : 1));
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {planClips,locate,musicPosition,musicGain}; return;
  }
  const video = $('mix-video'), audio = $('mix-audio'), slider = $('mix-position');
  let plan = [], mix = null, track = null, key = '', active = false, changing = false;
  let position = 0, index = 0, controller = null, frame = 0, lastSync = 0;
  const total = () => plan.at(-1)?.outputEnd || 0;
  const editKey = () => JSON.stringify([project?.id,clips,manualSelections(),readMix()]);
  function clock() {
    slider.value = position;
    $('mix-clock').textContent = `${time(position)} / ${time(total())}`;
  }
  function controls() {
    const available = Boolean(project && clips.length && !busy);
    $('mix-play').disabled = !available;
    $('mix-stop').disabled = !available;
    slider.disabled = !available || !plan.length;
    $('mix-play').textContent = active ? '暂停混剪' : '播放混剪';
  }
  function pause(message) {
    active = false; changing = false; controller?.abort(); controller = null;
    cancelAnimationFrame(frame); video.pause(); audio.pause(); controls(); clock();
    if (message) $('mix-state').textContent = message;
  }
  function reset(message) {
    pause(message); position = 0; plan = []; key = ''; slider.max = 0; clock(); controls();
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
  function gains() {
    video.volume = mix.music_id ? mix.original_volume : 1;
    audio.volume = mix.music_id ? musicGain(position,total(),mix) : 0;
  }
  async function move(seconds, play) {
    controller?.abort(); controller = new AbortController();
    const signal = controller.signal;
    changing = true; video.pause(); audio.pause();
    const target = locate(plan,seconds);
    if (!target) return;
    position = target.position; index = target.index; clock(); gains();
    video.playbackRate = plan[index].speed; video.preservesPitch = true;
    try {
      const seeks = [seek(video,target.source,signal)];
      if (track) seeks.push(seek(audio,musicPosition(position,mix.start,track.duration),signal));
      await Promise.all(seeks);
      if (signal.aborted) return;
      changing = false;
      if (play && active) {
        await Promise.all([video.play(),...(track ? [audio.play()] : [])]);
        if (signal.aborted) return;
        if (!active) { video.pause(); audio.pause(); return; }
        $('mix-state').textContent = `正在预览第 ${index+1} / ${plan.length} 段`;
        frame = requestAnimationFrame(tick);
      }
    } catch (error) { if (!signal.aborted) fail(error); }
  }
  function tick(now) {
    if (!active || changing) return;
    if (busy || key !== editKey()) { reset('设置已变化，请重新播放混剪预览。'); return; }
    const c = plan[index];
    position = Math.max(c.outputStart,Math.min(c.outputEnd,c.outputStart+(video.currentTime-c.start)/c.speed));
    clock(); gains();
    if (video.currentTime >= c.end-0.01 || video.ended) {
      if (index === plan.length-1) { position = total(); pause('预览结束。可回到开头或调整设置后重播。'); }
      else move(c.outputEnd,true);
      return;
    }
    if (track && now-lastSync > 250 && !video.paused && video.readyState >= 3 && !audio.seeking) {
      lastSync = now;
      const expected = musicPosition(position,mix.start,track.duration);
      const delta = Math.abs(audio.currentTime-expected);
      if (Math.min(delta,Math.abs(track.duration-delta)) > 0.15) audio.currentTime = expected;
    }
    frame = requestAnimationFrame(tick);
  }
  function prepare() {
    validateMusicFields();
    if (clips.some(c => !validRange(c.start,c.end))) throw new Error('请先修正片段范围');
    plan = planClips(clips,transitionRows()); mix = readMix();
    track = mix.music_id ? musicTracks.find(t => t.id === mix.music_id) : null;
    const nextKey = editKey();
    if (key !== nextKey) position = 0;
    key = nextKey; slider.max = total();
    const source = `/api/projects/${project.id}/source`;
    if (video.getAttribute('src') !== source) video.src = source;
    if (track && audio.getAttribute('src') !== track.url) audio.src = track.url;
    audio.loop = true; audio.playbackRate = 1;
    controls(); clock();
  }
  $('mix-play').onclick = () => {
    if (active) { pause('预览已暂停。继续播放将从当前位置开始。'); return; }
    try {
      prepare(); if (!plan.length) return;
      $('video').pause(); $('music-preview').pause(); $('result').pause(); previewEnd = null;
      if (position >= total()-0.01) position = 0;
      active = true; controls(); $('mix-state').textContent = '正在准备混剪预览…'; move(position,true);
    } catch (error) { fail(error); }
  };
  $('mix-stop').onclick = () => { pause('已回到开头。'); position = 0; clock(); if (plan.length) move(0,false); };
  slider.addEventListener('input',() => { const target = Number(slider.value); pause('已定位，点击播放混剪继续。'); move(target,false); });
  // Pause BGM while video buffers; resume at the picture position after recovery.
  video.addEventListener('waiting',() => {
    if (active) { audio.pause(); if (!changing) $('mix-state').textContent = '画面缓冲中，配乐已同步暂停…'; }
  });
  video.addEventListener('playing',() => {
    if (active && !changing) $('mix-state').textContent = `正在预览第 ${index+1} / ${plan.length} 段`;
    if (active && !changing && track) {
      audio.currentTime = musicPosition(position,mix.start,track.duration);
      const current = controller;
      audio.play().catch(error => { if (active && controller === current) fail(error); });
    }
  });
  for (const media of [video,audio]) media.addEventListener('error',() => { if (active) fail(new Error('浏览器无法读取媒体')); });
  // Stop competing players and edits without changing the original editor handlers.
  for (const media of [$('video'),$('music-preview'),$('result')]) media.addEventListener('play',() => { if (active) pause('已切换到其他播放器，混剪预览暂停。'); });
  document.addEventListener('input',event => {
    if (event.target === slider) return;
    if (event.target.closest('#clips, #mix-fields') || event.target.id === 'music-select') reset('设置已变化，请重新播放混剪预览。');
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
  controls();
})();
