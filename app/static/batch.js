// Multi-source adapters share the existing project, editor and job queue.
let activeSource = null;
let previewRequest = 0;
let uploadErrors = [];

function sourceOf(clip) {
  if (!project?.sources) return project;
  return project.sources.find(s => s.source_id === (clip?.source_id ?? activeSource));
}
function sourceUrl(clip) {
  const id = sourceOf(clip)?.source_id;
  return '/api/projects/' + project.id + '/source' + (id ? '?source_id=' + id : '');
}
function sourceLabel(clip) {
  const item = sourceOf(clip);
  return (project.sources.indexOf(item)+1) + ' · ' + item.name;
}
function showSources() {
  const items = project?.sources;
  $('source-tools').hidden = !project || (items && !items.some(item => item.kind !== 'image'));
  $('start-ai-picks').disabled = busy;
  $('combined-output').hidden = !items || $('result').hidden;
  $('sources').hidden = !items?.length;
  $('sources').disabled = busy;
  document.querySelector('label[for="sources"]').hidden = !items?.length;
  $('append').disabled = busy;
  $('target-seconds').disabled = busy;
  if (!items) return;
  $('add').disabled = busy || !items.length;
  const labels = {pending:'待分析',ready:'已分析',failed:'分析失败，可重试'};
  const options = items.map(s => {
    const count = clips.filter(c => c.source_id === s.source_id).length;
    return new Option(sourceLabel(s)+' · '+labels[s.status]+' · 入选 '+count+' 段',s.source_id);
  });
  $('sources').replaceChildren(...options);
  $('sources').value = activeSource;
}
function switchSource(id) {
  previewRequest++;
  activeSource = id;
  const item = sourceOf(), video = $('video');
  previewEnd = null;
  video.pause();
  video.playbackRate = 1;
  $('empty').hidden = Boolean(item);
  $('source-name').textContent = item?.name || '等待导入';
  $('metadata').textContent = item ? time(item.duration)+' · '+item.width+' × '+item.height+' · '+(item.bytes/1048576).toFixed(1)+' MB' : '';
  if (item) video.src = sourceUrl();
  else { video.removeAttribute('src'); video.load(); }
  $('start').max = $('end').max = item?.duration || 0;
  $('start').value = 0;
  $('end').value = Math.min(10,item?.duration || 0);
  $('sources').value = id;
  renderTimeline();
}
function playSource(clip, action, speed, tailEnd) {
  if (activeSource !== clip.source_id) switchSource(clip.source_id);
  const video = $('video'), request = ++previewRequest;
  function start() {
    if (request !== previewRequest) return;
    video.currentTime = action === 'tail' ? clip.end : clip.start;
    previewEnd = action === 'tail' ? tailEnd : clip.end;
    video.playbackRate = speed;
    video.play().catch(e => { if (request === previewRequest) notice(e.message,true); });
  }
  if (video.readyState >= 1) start();
  else video.addEventListener('loadedmetadata',start,{once:true});
}
function batchProgress(message) {
  $('batch-progress').textContent = [message,...uploadErrors].filter(Boolean).join('\n');
}
async function importBatch(files, append = false, addToTrack = null) {
  if (busy || !files.length) return;
  if (addToTrack && clips.length + files.length > 100) return notice('导轨最多支持 100 个片段',true);
  busy = true; status();
  setLayoutLoading(true, '正在导入素材…', true);
  uploadErrors = [];
  try {
    const target = project?.target || 60;
    if (append && dirty) await save();
    const batch = append ? project : await api('/api/batches?target='+target,{method:'POST'});
    const url = '/api/projects/'+batch.id;
    const added = [];
    let audioAdded=0;
    for (const [i,file] of files.entries()) {
      setLayoutLoading(true, `正在导入 ${i+1} / ${files.length}`);
      batchProgress('正在导入 '+(i+1)+' / '+files.length+' · '+file.name);
      try {
        if (file.size > 2 * 1024 ** 3) throw new Error('超过 2 GiB');
        const form = new FormData();
        form.append('file',file);
        if (/\.(mp3|wav|m4a|aac|flac|ogg)$/i.test(file.name) && !addToTrack) {
          await api('/api/music',{method:'POST',body:form});
          audioAdded++;
          continue;
        }
        const updated = await api(url+'/sources',{method:'POST',body:form});
        added.push(updated.sources.at(-1).source_id);
      } catch (error) { uploadErrors.push(file.name+' · '+error.message); }
    }

    const errors = uploadErrors;
    if (audioAdded) await refreshMusic();
    await refreshProjects(batch.id);
    await openProject(batch.id);
    uploadErrors = errors;
    if (addToTrack && added.length) addToTrack(added);
    batchProgress(added.length||audioAdded ? '' : '导入失败，请重新选择素材。');
  } catch (error) { busy = false; notice(error.message,true); }
  finally { setLayoutLoading(false);status(); }
}
$('append').onclick = () => $('append-files').click();
$('append-files').onchange = event => {
  const files = Array.from(event.target.files);
  event.target.value = '';
  importBatch(files,true);
};
$('sources').onchange = event => switchSource(event.target.value);
function projectMusicTracks() {
  const removed = new Set(project?.removed_music_ids);
  return musicTracks.filter(track => !removed.has(track.id));
}

async function removeAsset(item, isAudio) {
  if (busy || !project) return;
  const sid = item.source_id ?? item.id;
  const count = isAudio ? 0 : clips.filter(c => (c.source_id ?? project.id) === sid).length;
  const impact = isAudio && readMix().music_id === sid ? '及当前配乐' : count ? '及其 '+count+' 个片段' : '';
  if (!confirm('从当前项目移除「'+item.name+'」'+impact+'？电脑上的原文件会保留。')) return;
  const previous = activeSource;
  busy = true; status();
  try {
    if (dirty) await save();
    const id = project.id;
    const endpoint = isAudio ? 'music' : 'sources';
    await api(`/api/projects/${id}/${endpoint}/${sid}?base_revision=${project.revision ?? 0}`,{method:'DELETE'});
    await refreshProjects(id);
    await openProject(id);
    if (previous !== activeSource && project.sources?.some(s => s.source_id === previous)) switchSource(previous);
  } catch (error) { busy = false; notice(error.message,true); }
  finally { status(); }
}
window.importAssets = files => importBatch(files, Boolean(project));
