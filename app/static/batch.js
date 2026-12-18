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
  $('source-tools').hidden = !project;
  $('combined-output').hidden = !items || $('result').hidden;
  for (const id of ['sources','remove-source','regenerate']) {
    $(id).hidden = !items?.length;
    $(id).disabled = busy;
  }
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
function targetSeconds() {
  const value = $('target-seconds').valueAsNumber;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('目标时长请填写正整数秒');
  return value;
}
async function importBatch(files, append = false, addToTrack = null) {
  if (busy || !files.length) return;
  if (addToTrack && clips.length + files.length > 100) return notice('导轨最多支持 100 个片段，请减少添加数量',true);
  if (append && !addToTrack && clips.length && !confirm('将所有原片一起筛选并生成一条新集锦，替换当前选段和转场。之前导出的成片仍可下载。继续吗？')) return;
  if (!append && dirty && !confirm('当前有未保存的修改，仍要新建混剪项目吗？')) return;
  busy = true; status();
  setLayoutLoading(true, '正在导入视频…', true);
  uploadErrors = [];
  try {
    const target = addToTrack ? project.target : targetSeconds();
    if (append && dirty) await save();
    const batch = append ? project : await api('/api/batches?target='+target,{method:'POST'});
    const url = '/api/projects/'+batch.id;
    const added = [];
    for (const [i,file] of files.entries()) {
      setLayoutLoading(true, `正在导入 ${i+1} / ${files.length}`);
      batchProgress('正在导入 '+(i+1)+' / '+files.length+' · '+file.name);
      try {
        if (file.size > 2 * 1024 ** 3) throw new Error('超过 2 GiB');
        const form = new FormData();
        form.append('file',file);
        const updated = await api(url+'/sources',{method:'POST',body:form});
        added.push(updated.sources.at(-1).source_id);
      } catch (error) { uploadErrors.push(file.name+' · '+error.message); }
    }
    if (added.length && !addToTrack) await api(url+'/analyze?target='+target,{method:'POST'});
    const errors = uploadErrors;
    await refreshProjects(batch.id);
    await openProject(batch.id);
    uploadErrors = errors;
    if (addToTrack && added.length) addToTrack(added);
    batchProgress(added.length ? '已导入 '+added.length+' 条素材' : '没有成功导入的素材，请重新选择。');
  } catch (error) { busy = false; notice(error.message,true); }
  finally { status(); }
}
$('append').onclick = () => $('append-files').click();
$('append-files').onchange = event => {
  const files = Array.from(event.target.files);
  event.target.value = '';
  importBatch(files,true);
};
$('sources').onchange = event => switchSource(event.target.value);
$('remove-source').onclick = async () => {
  const count = clips.filter(c => c.source_id === activeSource).length;
  if (!confirm('移除「'+sourceOf().name+'」及其 '+count+' 个片段？电脑上的原文件会保留。')) return;
  busy = true; status();
  try {
    if (dirty) await save();
    const id = project.id;
    await api('/api/projects/'+id+'/sources/'+activeSource,{method:'DELETE'});
    await refreshProjects(id);
    await openProject(id);
  } catch (error) { busy = false; notice(error.message,true); }
  finally { status(); }
};
$('regenerate').onclick = async () => {
  if (clips.length && !confirm('重新筛选将替换当前选段和转场，继续吗？')) return;
  busy = true; status();
  setLayoutLoading(true, "正在重新筛选回合…");
  try {
    const target = targetSeconds();
    if (dirty) await save();
    const job = await api('/api/projects/'+project.id+'/analyze?target='+target,{method:'POST'});
    await monitor(job.id);
  } catch (error) { busy = false; status(); notice(error.message,true); }
};
