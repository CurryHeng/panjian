const $ = id => document.getElementById(id);
let beatSuggestion = null, beatUndo = null;
let project = null, clips = [], dirty = false, busy = false, timer = null, pollTimer = null;
const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const time = seconds => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${(seconds % 60).toFixed(1).padStart(4, '0')}`;
function notice(message, error = false) {
  $('notice').textContent = message; $('notice').classList.toggle('error', error);
  $('notice').style.display = 'block'; clearTimeout(timer);
  timer = setTimeout(() => $('notice').style.display = 'none', 6000);
}
async function api(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) {
    let detail = '操作失败，请稍后重试';
    try { detail = (await response.json()).detail || detail; } catch (_) {}
    throw new Error(typeof detail === 'string' ? detail : '参数无效，请检查输入');
  }
  return response.json();
}
const layoutLoader = $('layout-loader');
const layoutAnimation = $('layout-animation');
const layoutPoster = layoutLoader.querySelector('img');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function syncLayoutMotion() {
  if (layoutLoader.hidden || reducedMotion.matches || layoutAnimation.error) {
    layoutAnimation.hidden = true;
    layoutAnimation.pause();
    if (layoutAnimation.readyState) layoutAnimation.currentTime = 0;
    return;
  }
  if (!layoutAnimation.src) layoutAnimation.src = layoutAnimation.dataset.src;
  layoutAnimation.play().catch(() => {});
}
layoutAnimation.addEventListener('playing', () => {
  layoutAnimation.hidden = layoutLoader.hidden || reducedMotion.matches;
});
layoutAnimation.addEventListener('error', syncLayoutMotion);
reducedMotion.addEventListener('change', syncLayoutMotion);

// AI work does not set busy: users can stop a scan or change projects.
let jobStage = '', workflowStage = '';
function setWorkflowLoading(stage = '') {
  workflowStage = stage;
  renderLayoutLoading();
}
function setLayoutLoading(active, stage = '正在导入视频…', reveal = false) {
  jobStage = active ? stage : '';
  renderLayoutLoading(reveal);
}
function renderLayoutLoading(reveal = false) {
  const stage = jobStage || workflowStage;
  const active = Boolean(stage);
  if (active) $('layout-stage').textContent = stage;
  if (layoutLoader.hidden === !active) return;
  layoutLoader.hidden = !active;
  if (active && reveal) {
    layoutLoader.scrollIntoView({block: 'center', behavior: 'instant'});
  }
  if (active && !layoutPoster.src) layoutPoster.src = layoutPoster.dataset.src;
  syncLayoutMotion();
}

function status() {
  if (!busy) setLayoutLoading(false);
  $('save-state').textContent = !project ? '尚未选择素材' : dirty ? '有未保存修改' : '剪辑设置已保存至本机';
  $('save').disabled = !project || busy;
  $('export').disabled = !clips.length || busy;
  $('add').disabled = !project || busy;
  $('projects').disabled = busy;
  $('file').disabled = busy;
  document.querySelectorAll('.transition-control select').forEach(control => { control.disabled = busy; });
  musicStatus();
  showSources();
  document.querySelectorAll('.clip input, .clip textarea, .clip button, #start, #end, #mark-start, #mark-end').forEach(control => { control.disabled = busy; });
  document.querySelectorAll('.clip').forEach((card, i) => {
    const clip = clips[i], next = clips[i+1];
    const hasTail = validRange(clip.start, clip.end, clip) && clip.end < sourceOf(clip).duration;
    for (const name of ['tail','extend']) card.querySelector(`[data-action=${name}]`).disabled = busy || !hasTail;
    card.querySelector('[data-action=merge]').disabled = busy || !canMerge(clip, next);
    card.querySelector('[data-action=up]').disabled = busy || i === 0;
    card.querySelector('[data-action=down]').disabled = busy || i === clips.length-1;
  });
  document.dispatchEvent(new Event('editor:change'));
}
function renderTimeline() {
  const d = sourceOf()?.duration || 0;
  $('tl-track').innerHTML = d ? clips.filter(c => (!project.sources || c.source_id === activeSource) && validRange(c.start, c.end, c)).map(c => {
    const i = clips.indexOf(c);
    return `<span class="tl-clip" style="left:${c.start / d * 100}%;width:${(c.end - c.start) / d * 100}%" title="${escapeHtml(c.title)}">${String(i + 1).padStart(2, '0')}</span>`;
  }).join('') : '';
  movePlayhead();
}
function movePlayhead() {
  const d = sourceOf()?.duration || 0;
  $('tl-head').style.left = d ? `${Math.min(100, $('video').currentTime / d * 100)}%` : '0';
}
function render() {
  renderTimeline();
  $('count').textContent = clips.length;
  $('total').textContent = `共 ${clips.reduce((sum, c) => sum + Math.max(0, c.end - c.start) / (c.speed || 1), 0).toFixed(1)} 秒`;
  $('clips').innerHTML = clips.length ? clips.map((c, i) => `<article class="clip" data-index="${i}">
    ${project.sources ? '<div class="clip-source">'+escapeHtml(sourceLabel(c))+'</div>' : ''}
    <div class="clip-head"><span class="clip-index">${String(i + 1).padStart(2, '0')}</span><input data-key="title" aria-label="片段标题" maxlength="200" placeholder="给这个回合起个名字" value="${escapeHtml(c.title)}"></div>
    <div class="clip-times"><input data-key="start" aria-label="片段开始秒数" type="number" min="0" step="0.1" value="${c.start}"><span>→</span><input data-key="end" aria-label="片段结束秒数" type="number" min="0" step="0.1" value="${c.end}"><span>秒</span></div>
    <label class="clip-speed">播放速度（0.5–2 倍，1 为原速）<input data-key="speed" aria-label="片段播放速度" type="number" min="0.5" max="2" step="any" value="${c.speed ?? 1}"></label>
    <textarea data-key="notes" aria-label="片段备注" maxlength="4000" placeholder="记录配合亮点或待确认的细节">${escapeHtml(c.notes)}</textarea>
    <div class="clip-actions"><button data-action="tail">预览后两秒</button><button data-action="extend">延长两秒</button><button data-action="merge" title="仅合并速度相同且相接或重叠的两个片段">合并下一段</button></div>
    <div class="clip-actions"><button data-action="preview">预览</button><button data-action="up">↑</button><button data-action="down">↓</button><button class="delete" data-action="delete">移除</button></div></article>`).join('') : '<div class="empty-list">还没有选中回合<br><small>在左侧标记起止时间，添加第一个片段。</small></div>';
  refreshTransitions(true); status();
}
async function refreshProjects(selected) {
  const projects = await api('/api/projects');
  $('projects').innerHTML = projects.length ? projects.map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('') : '<option value="">还没有素材，请先导入视频</option>';
  if (selected) $('projects').value = selected;
  return projects;
}
function validRange(start, end, clip) {
  return project && Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start && end <= sourceOf(clip)?.duration;
}
function canMerge(a, b) {
  return b && a.source_id === b.source_id && (a.speed || 1) === (b.speed || 1) && validRange(a.start,a.end,a) && validRange(b.start,b.end,b)
    && Math.max(a.start,b.start) <= Math.min(a.end,b.end);
}
async function openProject(id) {
  if (!id) return;
  busy = true; status();
  try {
  clearTimeout(pollTimer);
  project = await api(`/api/projects/${id}`); clips = project.clips; restoreTransitions(); dirty = false;
  restoreMix();
  uploadErrors = [];
  batchProgress('');
  $('target-seconds').value = project.target || 60;
  switchSource(project.sources?.[0]?.source_id ?? null);
  resetBeats();
  $('job').textContent = ''; $('downloads').replaceChildren(); $('result').removeAttribute('src'); $('result').hidden = true; $('download-options').hidden = true; render();
  localStorage.setItem('zhuying-project', id);
  const jobs = await api(`/api/projects/${id}/exports`);
  jobs.filter(j => j.status === 'completed').forEach(addDownload);
  const pending = jobs.find(j => ['queued', 'running'].includes(j.status));
  busy = false;
  if (pending) { busy = true; monitor(pending.id); }
  else if (jobs.length && !jobs.some(j=>j.status==='completed')) $('job').textContent = jobs[jobs.length-1].error || '';
  if (!pending) document.dispatchEvent(new CustomEvent('editor:loaded'));
  } catch (error) { busy = false; throw error; }
  finally { status(); }
}
function safeDownloadName() {
  let name = ($('download-name').value || '').trim().replace(/[\\/:*?"<>|]/g, '_');
  if (!name) name = 'zhuying-highlight';
  if (!/\.mp4$/i.test(name)) name += '.mp4';
  $('download-name').value = name;
  return name;
}

async function chooseLocation(job) {
  const name = safeDownloadName();
  if (!window.showSaveFilePicker) {
    const link = document.createElement('a'); link.href = job.download_url; link.download = name; link.click();
    notice('当前浏览器不支持选择位置，已使用默认下载位置'); return;
  }
  try {
    const handle = await window.showSaveFilePicker({suggestedName: name, types: [{description: 'MP4 视频', accept: {'video/mp4': ['.mp4']}}]});
    const response = await fetch(job.download_url); if (!response.ok) throw new Error('下载文件失败');
    const writable = await handle.createWritable(); await writable.write(await response.blob()); await writable.close();
    notice('视频已保存到选择的位置');
  } catch (error) {
    if (error.name !== 'AbortError') notice(error.message || '保存失败，请重试', true);
  }
}

$('download-name').addEventListener('blur', safeDownloadName);

function addDownload(job) {
  if ($('quality-preview')) return;
  if (document.getElementById(`download-${job.id}`)) return;
  const a = document.createElement('a'); a.id = `download-${job.id}`;
  a.href = job.download_url; a.download = safeDownloadName(); a.textContent = job.music_name ? '下载配乐集锦' : '下载原声集锦';
  a.addEventListener('click', () => { a.download = safeDownloadName(); });
  $('downloads').prepend(a);
  $('download-options').hidden = false;
  $('choose-location').onclick = () => chooseLocation(job);
  const combined = Boolean(project.sources);
  const result = $('result');
  if (combined) {
    $('combined-player').append(result);
    $('combined-info').textContent = job.included ?
      `${job.included} / ${job.total} 条素材入选 · ${job.segments} 个片段` : '已导出版本';
    $('combined-download').href = job.download_url;
    $('combined-download').onclick = () => { $('combined-download').download = safeDownloadName(); };
  } else {
    $('result-home').after(result);
  }
  $('combined-output').hidden = !combined;
  result.hidden = false; result.src = job.download_url;
}
async function save() {
  validateMusicFields();
  if (clips.some(c => !Number.isFinite(c.speed ?? 1) || (c.speed ?? 1) < 0.5 || (c.speed ?? 1) > 2)) throw new Error('片段速度需在 0.5 到 2 倍之间');
  if (clips.some(c => !validRange(c.start, c.end, c))) throw new Error('请检查每个片段：0 ≤ 开始 < 结束 ≤ 视频时长');
  project = await api(`/api/projects/${project.id}/clips`, {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({base_revision:project.revision ?? 0, clips, mix:readMix(), transitions:manualSelections()})});
  dirty = false; status();
}
async function monitor(id) {
  if (busy && layoutLoader.hidden) setLayoutLoading(true, "正在准备集锦…");
  try {
    const job = await api(`/api/jobs/${id}`);
    if (!['queued', 'running'].includes(job.status)) setLayoutLoading(false);
    $('job').textContent = {queued:'等待处理…',running: job.stage==='analyzing'?'正在分析比赛画面并选择回合…':job.stage==='mixing'?'正在混合背景音乐与现场声…':'正在生成高清集锦…',completed:'集锦已生成，可以播放或下载。',failed:job.error,no_candidates:job.error}[job.status];
    if (project.sources) {
      const message = job.status === 'analyzed' ? '追加分析完成，原有选段已保留。' :
        job.status === 'running' && job.current && job.stage === 'analyzing' ?
          `正在分析 ${job.current} / ${job.total} · ${job.filename}` : $('job').textContent;
      $('job').textContent = message;
      batchProgress(message + (job.over_target ? ' 为保留完整片段，预计时长超过目标。' : ''));
    }
    if (jobStage) {
      setLayoutLoading(true, $('job').textContent.split(' · ')[0]);
    }
    if (job.status === 'completed') addDownload(job);
    if (['completed', 'failed','no_candidates','analyzed'].includes(job.status)) {
      if (job.automatic && (project.sources || job.status==='completed')) {
        project = await api(`/api/projects/${job.project_id}`); clips = project.clips; restoreTransitions(); render();
      }
      busy = false; status();
      if (job.automatic) document.dispatchEvent(new CustomEvent('editor:loaded', {detail:job}));
      return;
    }
    pollTimer = setTimeout(() => monitor(id), 1500);
  } catch (error) { busy = false; status(); notice(error.message, true); }
}
$('file').addEventListener('change', async event => {
  if (window.importAssets) {
    const files = Array.from(event.target.files);
    event.target.value = '';
    return window.importAssets(files);
  }
  if (event.target.files.length > 1) {
    const files = Array.from(event.target.files);
    event.target.value = '';
    return importBatch(files);
  }
  const file = event.target.files[0]; if (!file) return;
  if (dirty && !confirm('当前片段有未保存修改，仍要导入其他素材吗？')) { event.target.value = ''; return; }
  if (file.size > 2 * 1024 ** 3) { notice('单个视频不能超过 2 GiB', true); return; }
  busy = true; status(); notice('正在导入并读取视频，请稍候…');
  setLayoutLoading(true, '正在导入视频…', true);
  const form = new FormData(); form.append('file', file);
  try { const p = await api('/api/projects?auto=true', {method:'POST', body:form}); await refreshProjects(p.id); await openProject(p.id); notice('视频已导入，集锦将自动生成'); }
  catch (error) { busy = false; notice(error.message, true); }
  finally { status(); event.target.value = ''; }
});
$('projects').addEventListener('change', async event => {
  if (dirty && !confirm('当前有未保存修改，仍要切换吗？')) { event.target.value = project.id; return; }
  try { await openProject(event.target.value); } catch (e) { notice(e.message, true); }
});
$('mark-start').onclick = () => $('start').value = $('video').currentTime.toFixed(2);
$('mark-end').onclick = () => $('end').value = $('video').currentTime.toFixed(2);
$('add').onclick = () => {
  const start = Number($('start').value), end = Number($('end').value);
  if (!validRange(start, end)) return notice('请设置有效起止时间：开始需早于结束，并且不能超出素材时长', true);
  if (clips.length >= 100) return notice('首版最多支持 100 个片段', true);
  clips.push({source_id:activeSource ?? undefined, id:crypto.randomUUID(), start, end, title:`精彩回合 ${clips.length + 1}`, notes:''}); dirty = true; render();
};
$('clips').addEventListener('input', event => {
  const key = event.target.dataset.key; if (!key) return;
  const index = Number(event.target.closest('.clip').dataset.index);
  clips[index][key] = ['start','end','speed'].includes(key) ? event.target.valueAsNumber : event.target.value;
  dirty = true; $('total').textContent = `共 ${clips.reduce((s,c) => s + Math.max(0,c.end-c.start)/(c.speed || 1),0).toFixed(1)} 秒`; refreshTransitions(); renderTimeline(); status();
});
$('timeline').addEventListener('click', event => {
  if (!project) return;
  previewEnd = null; $('video').playbackRate = 1;
  const box = $('timeline').getBoundingClientRect();
  $('video').currentTime = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)) * sourceOf().duration;
});
let previewEnd = null;
$('clips').addEventListener('click', event => {
  const action = event.target.dataset.action; if (!action) return;
  const i = Number(event.target.closest('.clip').dataset.index);
  const clip = clips[i];
  const tailEnd = Math.min(clip.end + 2, sourceOf(clip).duration);
  if (action === 'preview' || action === 'tail') {
    if (!validRange(clips[i].start, clips[i].end, clip)) return notice('请先修正片段时间', true);
    const speed = action === 'tail' ? 1 : (clip.speed ?? 1);
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) return notice('请先修正片段速度', true);
    if (project.sources) return playSource(clip,action,speed,tailEnd);
    $('video').playbackRate = speed;
    $('video').currentTime = action === 'tail' ? clip.end : clip.start;
    previewEnd = action === 'tail' ? tailEnd : clip.end;
    $('video').play().catch(e => notice(`播放器无法播放该格式：${e.message}`, true)); return;
  }
  if (action === 'extend') clip.end = tailEnd;
  if (action === 'merge') {
    const next = clips[i+1];
    if (!canMerge(clip, next)) return;
    const title = [...new Set([clip.title,next.title].filter(Boolean))].join(' / ');
    const notes = [clip.notes,next.notes].filter(Boolean).join('\n');
    if (title.length > 200 || notes.length > 4000) return notice('合并后标题或备注过长，请先精简再合并', true);
    Object.assign(clip,{start:Math.min(clip.start,next.start),end:Math.max(clip.end,next.end),title,notes});
    clips.splice(i+1,1);
  }
  if (action === 'delete') clips.splice(i, 1);
  if (action === 'up' && i > 0) [clips[i-1],clips[i]] = [clips[i],clips[i-1]];
  if (action === 'down' && i < clips.length-1) [clips[i+1],clips[i]] = [clips[i],clips[i+1]];
  dirty = true; render();
});
$('video').addEventListener('timeupdate', () => {
  $('playhead').textContent = time($('video').currentTime); movePlayhead();
  if (previewEnd !== null && $('video').currentTime >= previewEnd) { $('video').pause(); previewEnd = null; $('video').playbackRate = 1; }
});
$('video').addEventListener('error', () => notice('浏览器不能预览该视频编码。建议使用 H.264 编码的 MP4；服务端导出仍可能可用。', true));
$('save').onclick = async () => {
  busy = true; status();
  try { await save(); notice('剪辑设置已保存'); }
  catch (e) { notice(e.message, true); }
  finally { busy = false; status(); }
};
$('export').onclick = async () => {
  busy = true; status();
  setLayoutLoading(true, "正在生成集锦…");
  try { await save(); const job = await api(`/api/projects/${project.id}/exports`, {method:'POST'}); await monitor(job.id); }
  catch (e) { busy = false; status(); notice(e.message, true); }
};
window.addEventListener('beforeunload', event => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });
(async () => {
  try {
    try { await refreshMusic(); } catch (error) { notice('音乐列表暂不可用，可继续编辑视频', true); }
    const projects = await refreshProjects();
    const remembered = readZhuyingStorage(localStorage, 'zhuying-project');
    const chosen = projects.find(p => p.id === remembered) || projects[0];
    if (chosen) { $('projects').value = chosen.id; await openProject(chosen.id); }
  } catch (e) { notice(e.message, true); }
})();


// Music extension: saved atomically with the existing clip selection.
let musicTracks = [];
function readMix() {
  if (!$('music-select').value) return {music_id:null,start:0,music_volume:0.7,original_volume:0.35,fade_in:0.5,fade_out:1.5};
  return {music_id: $('music-select').value,
    timeline_start: Number($('music-offset').value),
    duration: Number($('music-length').value),
    loop: $('music-loop').checked,
    start: Number($('music-start').value),
    music_volume: Number($('music-volume').value) / 100,
    original_volume: Number($('original-volume').value) / 100,
    fade_in: Number($('music-fade-in').value), fade_out: Number($('music-fade-out').value)};
}
function musicStatus() {
  $('music-select').disabled = !project || busy;
  $('music-file').disabled = !project || busy;
  $('mix-fields').disabled = !project || busy || !$('music-select').value;
  $('beat-analyze').disabled = !project || busy || !$('music-select').value || !clips.length;
  $('beat-apply').disabled = busy || !beatSuggestion || beatSuggestion.key !== beatKey();
  $('beat-undo').disabled = busy || !beatUndo || beatUndo.key !== beatKey();
}
function musicLabels() {
  $('music-volume-value').textContent = `${$('music-volume').value}%`;
  $('original-volume-value').textContent = `${$('original-volume').value}%`;
  $('music-preview').volume = Number($('music-volume').value) / 100;
}
async function refreshMusic(selected) {
  musicTracks = await api('/api/music');
  $('music-select').innerHTML = '<option value="">不添加背景音乐</option>' +
    musicTracks.map(m => `<option value="${m.id}">${escapeHtml(m.name)}</option>`).join('');
  if (selected) $('music-select').value = selected;
}
function restoreMix() {
  const mix = project.mix || {music_id:null,start:0,music_volume:0.7,original_volume:0.35,fade_in:0.5,fade_out:1.5};
  if (mix.music_id && !musicTracks.some(m => m.id === mix.music_id)) {
    const option = new Option('音乐文件已移走，请重新选择', mix.music_id);
    $('music-select').add(option);
  }
  $('music-select').value = mix.music_id || '';
  $('music-offset').value = mix.timeline_start ?? 0;
  const track = musicTracks.find(m => m.id === mix.music_id);
  // Freeze the original video-length mix when opening a project from before clip editing.
  const length = mix.duration ?? (pictureDuration() || track?.duration || 0);
  $('music-length').value = length.toFixed(3);
  $('music-loop').checked = mix.loop ?? (mix.duration == null && mix.start + length > track?.duration);
  $('music-start').value = mix.start;
  $('music-volume').value = Math.round(mix.music_volume * 100);
  $('original-volume').value = Math.round(mix.original_volume * 100);
  $('music-fade-in').value = mix.fade_in;
  $('music-fade-out').value = mix.fade_out;
  updateMusicPreview();
}
function updateMusicPreview() {
  const track = musicTracks.find(m => m.id === $('music-select').value);
  const audio = $('music-preview');
  audio.pause();
  audio.hidden = !track;
  if (track) {
    if (audio.getAttribute('src') !== track.url) audio.src = track.url;
    $('music-start').max = Math.max(0, track.duration - 0.001).toFixed(3);
    $('music-info').textContent = `音乐时长 ${time(track.duration)}。拖动音轨移动片段，拖动两端修剪。仅导出视频范围内的声音。`;
    seekMusic();
  } else {
    audio.removeAttribute('src'); audio.load();
    $('music-info').textContent = $('music-select').value ? '找不到原音乐，请重新选择或上传。' : '当前保留视频原声，不添加背景音乐。';
  }
  musicLabels(); musicStatus();
}
function seekMusic() {
  const audio = $('music-preview');
  if (audio.readyState >= 1) audio.currentTime = Math.min(Number($('music-start').value) || 0, audio.duration || 0);
}
function validateMusicFields() {
  if (!$('music-select').value) return;
  const track = musicTracks.find(m => m.id === $('music-select').value);
  if (!track) throw new Error('音乐文件已移走，请重新选择或上传');
  for (const id of ['music-start', 'music-fade-in', 'music-fade-out']) {
    if (!$(id).value.trim() || !$(id).checkValidity()) throw new Error('请检查音乐起点和淡入淡出时长');
  }
  if (Number($('music-start').value) >= track.duration) throw new Error('音乐起点必须小于音乐时长');
  const mix = readMix();
  if (!$('music-offset').checkValidity() || !$('music-length').checkValidity() ||
      (!mix.loop && mix.start + mix.duration > track.duration + 1e-6)) throw new Error('请检查音乐位置和片段时长，不能超出音频素材范围');
}
function pictureDuration() {
  return clips.reduce((sum,c) => sum + editedClipDuration(c),0)
    - transitionRows().reduce((sum,t) => sum + t.duration,0);
}
function newMusicClip() {
  const track = musicTracks.find(m => m.id === $('music-select').value);
  const duration = pictureDuration();
  $('music-loop').checked = false;
  $('music-offset').value = 0;
  $('music-length').value = track ? Math.min(track.duration, duration>0 ? duration : track.duration).toFixed(3) : '';
}
function limitMusicLength() {
  const mix = readMix(), track = musicTracks.find(m => m.id === mix.music_id);
  if (!mix.loop && track && mix.duration && mix.start < track.duration && mix.start + mix.duration > track.duration)
    $('music-length').value = (track.duration - mix.start).toFixed(3);
}
$('music-preview').addEventListener('loadedmetadata', seekMusic);
$('music-preview').addEventListener('error', () => { if (!$('music-preview').hidden) notice('音乐无法试听，请重新选择可播放的音频', true); });
$('music-select').addEventListener('change', () => {
  newMusicClip();
  $('music-start').value = 0; dirty = true; updateMusicPreview(); status();
});
for (const id of ['music-start','music-offset','music-length','music-volume','original-volume','music-fade-in','music-fade-out']) {
  $(id).addEventListener('input', () => { dirty = true; musicLabels(); status(); });
}
$('music-start').addEventListener('change', seekMusic);
$('music-loop').addEventListener('change', () => { limitMusicLength(); dirty=true; status(); });
$('music-start').addEventListener('change', () => { limitMusicLength(); status(); });
$('music-mark').onclick = () => { $('music-start').value = $('music-preview').currentTime.toFixed(2); limitMusicLength(); dirty = true; status(); };
$('music-file').addEventListener('change', async event => {
  const file = event.target.files[0]; if (!file) return;
  if (file.size > 100 * 1024 * 1024) { notice('背景音乐上限为 100 MiB', true); event.target.value = ''; return; }
  busy = true; status();
  try {
    const form = new FormData(); form.append('file', file);
    const track = await api('/api/music', {method:'POST', body:form});
    await refreshMusic(track.id); $('music-start').value = 0; dirty = true;
    newMusicClip();
    updateMusicPreview(); notice('音乐已导入，请保存剪辑设置或生成集锦');
  } catch (e) { notice(e.message, true); }
  finally { busy = false; status(); event.target.value = ''; }
});


// Beat suggestions preserve source ranges; modest retiming aligns cuts to audible onsets.
function beatKey() {
  const {music_id,start,timeline_start,duration,loop} = readMix();
  return JSON.stringify([project?.id, clips, manualSelections(), music_id,start,timeline_start,duration,loop]);
}
function resetBeats() {
  beatSuggestion = null; beatUndo = null;
  $('beat-info').textContent = '分析音乐重音，建议以小幅变速对齐切点。保留动作范围，应用后请观看成片确认。';
}
$('beat-analyze').onclick = async () => {
  busy = true; status(); beatSuggestion = null;
  try {
    validateMusicFields();
    if (clips.some(c => !validRange(c.start, c.end, c) || !Number.isFinite(c.speed ?? 1) || (c.speed ?? 1) < 0.5 || (c.speed ?? 1) > 2)) throw new Error('请先修正片段范围和速度');
    const edges = transitionRows();
    const duration = clips.reduce((sum,c) => sum + editedClipDuration(c), 0)
      - edges.reduce((sum, edge) => sum + edge.duration, 0);
    if (duration > 180) throw new Error('当前节拍建议支持 180 秒以内的集锦，请先缩短选段');
    $('beat-info').textContent = '正在分析音乐重音…';
    const mix = readMix(), key = beatKey();
    const length = Math.min(duration-mix.timeline_start,mix.duration ?? duration);
    if (length<=0) throw new Error('请将音乐移到视频范围内');
    const data = await api(`/api/music/${mix.music_id}/beats?start=${mix.start}&duration=${length}`);
    data.beats = data.beats.filter(t=>t<length).map(t=>t+mix.timeline_start);
    let cursor = 0, changes = 0;
    const proposed = clips.map((c, i) => {
      const baseSpeed = c.speed ?? 1;
      const length = editedClipDuration(c), overlap = edges[i]?.duration ?? 0;
      const target = cursor + length - overlap;
      // The final boundary has no subsequent shot; leave its duration intact.
      const nearby = i === clips.length-1 ? [] : data.beats.filter(t => Math.abs(t-target) <= Math.min(0.35,length*0.08) && t > cursor);
      const beat = nearby.sort((a,b) => Math.abs(a-target)-Math.abs(b-target))[0];
      const speed = beat === undefined ? baseSpeed : Number((length * baseSpeed / (beat - cursor + overlap)).toFixed(6));
      const candidate = {...c, speed};
      const localClips = [clips[i - 1], candidate, clips[i + 1]].filter(Boolean);
      const stableOverlap = speed >= 0.5 && speed <= 2 && transitionRows(localClips)
        .every((edge, j) => edge.duration === edges[Math.max(0, i - 1) + j].duration);
      if (!stableOverlap || Math.abs(speed - baseSpeed) < 0.0001) { cursor = target; return {...c}; }
      changes++; cursor += editedClipDuration(candidate) - overlap;
      return {...c, speed};
    });
    beatSuggestion = changes ? {key, clips:proposed} : null;
    $('beat-info').textContent = changes ? `发现 ${data.beats.length} 个候选重音，建议微调 ${changes} 段速度（每段时长变化不超过 8%，最多 0.35 秒）。不改变动作起止范围。` : '当前切点附近没有适合的重音。可调整音乐起点后重试，或手动设置片段速度。';
  } catch (e) { $('beat-info').textContent = e.message; notice(e.message,true); }
  finally { busy = false; status(); }
};
$('beat-apply').onclick = () => {
  if (!beatSuggestion || beatSuggestion.key !== beatKey()) return;
  const before = clips.map(c => ({...c})); clips = beatSuggestion.clips; beatSuggestion = null;
  beatUndo = {clips:before,key:beatKey()}; dirty = true; render();
  $('beat-info').textContent = '已应用卡点变速。请预览并生成成片确认；也可以撤销本次应用。';
};
$('beat-undo').onclick = () => {
  if (!beatUndo || beatUndo.key !== beatKey()) return;
  clips = beatUndo.clips; resetBeats(); dirty = true; render();
};
$('video').addEventListener('ended', () => { previewEnd = null; $('video').playbackRate = 1; });
