(() => {
  const search = $('find-catches'), apply = $('apply-catches'), results = $('catch-results');
  const message = $('search-message'), file = $('catch-file'), method = $('focus-method');
  const video = $('video');
  let owner, rows = [], working = false;

  function refresh() {
    if (owner !== project?.id) {
      owner = project?.id;
      rows = [];
      results.replaceChildren();
      message.textContent = '';
    }
    const locked = working || busy;
    file.disabled = locked;
    search.disabled = locked || !owner;
    $('catch-options').hidden = !rows.length;
    method.disabled = locked;
    for (const row of rows) {
      row.check.disabled = row.kind.disabled = row.preview.disabled = row.manual.disabled = locked;
    }
    const count = rows.filter(row => row.check.checked).length;
    apply.disabled = locked || count === 0;
    apply.textContent = count ? `AI 剪辑所选 ${count} 段` : 'AI 剪辑所选片段';
  }

  function makeRow(window, container) {
    const line = document.createElement('div');
    line.className = 'catch-result clip-actions';
    line.innerHTML = `<label><input type="checkbox"> ${time(window.start)} – ${time(window.end)}</label>
      <select aria-label="候选动作"><option value="">待确认</option>
        <option value="sky">Sky</option><option value="layout">Layout</option></select>
      <button>预览原片</button><button>手动定位</button><span role="status"></span>`;
    const check = line.querySelector('input'), kind = line.querySelector('select');
    const [preview, manual] = line.querySelectorAll('button');
    const info = line.querySelector('span');
    kind.value = window.kind || '';
    line.title = window.models.join(' + ');
    check.onchange = refresh;
    preview.onclick = () => {
      video.playbackRate = 1;
      video.currentTime = window.start;
      previewEnd = window.end;
      video.play().catch(error => notice(error.message, true));
      video.scrollIntoView({block: 'center'});
    };
    manual.onclick = () => {
      video.pause();
      previewEnd = null;
      if (video.currentTime < window.start || video.currentTime > window.end) {
        video.currentTime = (window.start + window.end) / 2;
      }
      $('catch-kind').value = kind.value || 'sky';
      $('catch-impact').value = '';
      $('catch-impact').dispatchEvent(new Event('input'));
      check.checked = false;
      refresh();
      $('catch-heading').scrollIntoView({block: 'center'});
      $('catch-status').textContent = '暂停在触盘帧，使用当前时间，再选择推进中心并添加高光。';
    };
    container.append(line);
    return {window, check, kind, preview, manual, info};
  }

  async function find() {
    const id = owner;
    if (!id || busy || working) return;
    working = true;
    refresh();
    message.textContent = '本机正在分析姿态和运动，请稍候…';
    try {
      const windows = await api(`/api/projects/${id}/catch-candidates`, {method: 'POST'});
      if (project?.id !== id) return;
      results.replaceChildren();
      const more = document.createElement('details');
      const summary = document.createElement('summary');
      more.append(summary);
      const preferred = windows.filter(w => w.models.length > 1);
      const extra = windows.filter(w => w.models.length === 1);
      rows = preferred.map(w => makeRow(w, results));
      if (extra.length) {
        summary.textContent = `单模型候选 · ${extra.length} 段`;
        more.open = !preferred.length;
        results.append(more);
        rows.push(...extra.map(w => makeRow(w, more)));
      }
      message.textContent = rows.length
        ? `两模型共同推荐 ${preferred.length} 段。动作类型为估计值，请预览后勾选并确认类型。`
        : '未找到候选，可在下方手动标记接盘。';
    } catch (error) {
      if (project?.id === id) message.textContent = error.message;
    } finally {
      working = false;
      refresh();
    }
  }

  search.onclick = find;
  file.onchange = async () => {
    const selected = file.files[0];
    file.value = '';
    if (!selected || busy || working) return;
    if (dirty && !confirm('当前片段有未保存修改，仍要导入其他素材吗？')) return;
    busy = true;
    status();
    try {
      const form = new FormData();
      form.append('file', selected);
      const imported = await api('/api/projects', {method:'POST', body:form});
      await refreshProjects(imported.id);
      await openProject(imported.id);
      refresh();
      await find();
    } catch (error) {
      busy = false;
      status();
      notice(error.message, true);
    }
  };

  apply.onclick = async () => {
    const selected = rows.filter(row => row.check.checked).sort((a,b) => a.window.start - b.window.start);
    if (!selected.length || working || busy) return;
    if (selected.some(row => !row.kind.value)) return notice('请为勾选的待确认片段选择 Sky 或 Layout', true);
    if (clips.length + selected.length > 100) return notice('时间轴最多容纳 100 个片段', true);
    const id = project.id;
    working = busy = true;
    status();
    refresh();
    let added = 0;
    try {
      for (const row of selected) {
        const {start, end} = row.window;
        const kind = row.kind.value;
        row.info.textContent = '正在定位…';
        try {
          const effect = await api(`/api/projects/${id}/catch-focus`, {
            method: 'POST', headers: {'Content-Type':'application/json'},
            body: JSON.stringify({start, end, kind, method: method.value})
          });
          if (project?.id !== id) return;
          if (!effect) {
            row.info.textContent = '定位不确定，请手动定位或换方法';
            continue;
          }
          const hit = effect.impact;
          clips.push({id: crypto.randomUUID(), title: kind === 'sky' ? 'Sky · 腾空接盘' : 'Layout · 飞扑接盘',
            start: Math.max(0, +(hit - 1.15).toFixed(3)), end: Math.min(project.duration, +(hit + 1.25).toFixed(3)),
            speed: 1, notes: `预计触盘 ${hit} 秒 · ${effect.zoom} 倍推进`, catch_highlight: effect});
          dirty = true;
          added++;
          row.check.checked = false;
          row.info.textContent = `已添加 · ${hit} 秒`;
        } catch (error) {
          row.info.textContent = error.message;
        }
      }
      message.textContent = `已添加 ${added} / ${selected.length} 段。请在混剪预览中检查推进慢放。`;
    } finally {
      working = busy = false;
      render();
      refresh();
    }
  };
  new MutationObserver(refresh).observe($('save'), {attributes:true, attributeFilter:['disabled']});
  new MutationObserver(refresh).observe($('clips'), {childList:true});
  refresh();
})();
