(() => {
  const video = $('video'), results = $('agent-results'), message = $('agent-message');
  const search = $('agent-search'), cancel = $('agent-cancel'), apply = $('agent-apply');
  const provider = $('agent-provider'), kind = $('agent-kind'), manual = $('agent-manual'), file = $('agent-file');
  let owner, rows = [], scanning = false, requesting = false, editing = false, pollTimer;

  function controls() {
    const locked = !owner || busy || scanning || requesting || editing;
    file.disabled = busy || scanning || requesting || editing;
    search.disabled = provider.disabled = kind.disabled = manual.disabled = locked;
    cancel.hidden = !scanning;
    apply.disabled = locked || !rows.some(row => row.check.checked);
    $('agent-actions').hidden = !owner;
    for (const row of rows) {
      for (const control of row.element.querySelectorAll('input, select, button')) control.disabled = locked;
    }
  }

  function addCandidate(candidate, fromUser = false) {
    const element = document.createElement('div');
    element.className = 'clip-builder';
    element.innerHTML = `<div class="clip-actions">
      <label><input type="checkbox"> <span data-label></span></label>
      <label>类型 <select><option value="sky">Sky</option><option value="layout">Layout</option></select></label>
      <label>原片起点 <input type="number" min="0" step=".001"></label>
      <label>原片终点 <input type="number" min="0" step=".001"></label>
      <button type="button" data-preview>预览区间</button>
      <button type="button" data-plain>按普通片段入轨</button>
    </div><p class="hint" data-evidence></p><p class="hint" data-status role="status"></p>`;
    const [check, start, end] = element.querySelectorAll('input');
    const type = element.querySelector('select'), statusLine = element.querySelector('[data-status]');
    element.querySelector('[data-label]').textContent = `${fromUser ? '人工补选' : 'AI 候选'} ${rows.length + 1}`;
    element.querySelector('[data-evidence]').textContent = candidate.evidence || '';
    type.value = candidate.kind;
    start.value = candidate.start_ms / 1000;
    end.value = candidate.end_ms / 1000;
    check.checked = fromUser;
    check.onchange = controls;
    element.querySelector('[data-preview]').onclick = () => {
      if (!validRange(start.valueAsNumber, end.valueAsNumber)) return notice('请检查候选起止时间', true);
      previewEnd = end.valueAsNumber;
      video.playbackRate = 1;
      video.currentTime = start.valueAsNumber;
      video.play().catch(error => notice(error.message, true));
    };
    element.querySelector('[data-plain]').onclick = () => {
      const begin = start.valueAsNumber, finish = end.valueAsNumber;
      if (!validRange(begin, finish) || clips.length >= 100) return notice('区间无效或已达到片段上限', true);
      clips.push({id: crypto.randomUUID(), title: '待确认接盘', start: begin, end: finish, speed: 1, notes: ''});
      dirty = true;
      check.checked = false;
      statusLine.textContent = '已按普通片段入轨';
      render();
      controls();
    };
    rows.push({element, check, start, end, type, candidate, statusLine});
    results.append(element);
  }

  async function monitorAgent(id) {
    if (owner !== id) return;
    try {
      const state = await api(`/api/projects/${id}/catch-agent/search`);
      if (owner !== id) return;
      scanning = state.status === 'running';
      if (scanning) {
        if (!cancel.disabled) {
          message.textContent = state.total ? `已处理 ${state.done} / ${state.total} 个区间` : '正在读取原片画面…';
        }
        pollTimer = setTimeout(() => monitorAgent(id), 1300);
      } else if (state.status !== 'idle') {
        const label = state.status === 'cancelled' ? `已取消。处理了 ${state.done} / ${state.total} 个区间。`
          : (state.error || '查找结束。');
        const missed = (state.failures || []).map(item => `${time(item.start_ms / 1000)}–${time(item.end_ms / 1000)}`);
        const failure = missed.length ? ` ${missed.length} 个区间未完成（${state.failures[0].error}）。${missed.slice(0, 3).join('、')}` : '';
        provider.value = state.provider;
        kind.value = state.kind;
        message.textContent = `${label} 找到 ${state.candidates.length} 个候选。${failure}`;
        for (const candidate of state.candidates) addCandidate(candidate);
      }
    } catch (error) {
      if (owner === id) {
        message.textContent = error.message;
        scanning = false;
      }
    } finally {
      controls();
    }
  }

  function refresh() {
    if (owner !== project?.id) {
      owner = project?.id;
      rows = [];
      scanning = false;
      cancel.disabled = false;
      results.replaceChildren();
      clearTimeout(pollTimer);
      message.textContent = '';
      if (owner) monitorAgent(owner);
    }
    controls();
  }

  file.onchange = async () => {
    const source = file.files[0];
    file.value = '';
    if (!source || file.disabled) return;
    if (dirty && !confirm('当前片段有未保存修改，仍要导入其他素材吗？')) return;
    busy = true;
    status();
    controls();
    try {
      const form = new FormData();
      form.append('file', source);
      const imported = await api('/api/projects', {method:'POST', body:form});
      await refreshProjects(imported.id);
      await openProject(imported.id);
      refresh();
    } catch (error) {
      busy = false;
      status();
      controls();
      notice(error.message, true);
    }
  };

  search.onclick = async () => {
    const id = owner;
    requesting = true;
    controls();
    try {
      await api(`/api/projects/${id}/catch-agent/search`, {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({provider:provider.value, kind:kind.value})});
      if (owner !== id) return;
      rows = [];
      results.replaceChildren();
      cancel.disabled = false;
      await monitorAgent(id);
    } catch (error) {
      if (owner === id) message.textContent = error.message;
    } finally {
      requesting = false;
      controls();
    }
  };
  cancel.onclick = async () => {
    cancel.disabled = true;
    try {
      await api(`/api/projects/${owner}/catch-agent/cancel`, {method:'POST'});
      message.textContent = '正在取消，等待当前窗口结束…';
    } catch (error) {
      cancel.disabled = false;
      notice(error.message, true);
    }
  };
  manual.onclick = () => {
    const start = $('start').valueAsNumber, end = $('end').valueAsNumber;
    if (!validRange(start, end)) return notice('请先在下方标记原片起止时间', true);
    addCandidate({kind: kind.value === 'layout' ? 'layout' : 'sky',
      start_ms: Math.round(start * 1000), end_ms: Math.round(end * 1000)}, true);
    controls();
  };

  apply.onclick = async () => {
    const selection = rows.filter(row => row.check.checked);
    if (clips.length + selection.length > 100) return notice('时间轴最多容纳 100 个片段', true);
    const id = owner;
    editing = busy = true;
    status();
    controls();
    let added = 0;
    try {
      for (const row of selection) {
        const begin = row.start.valueAsNumber, finish = row.end.valueAsNumber;
        if (!validRange(begin, finish)) { row.statusLine.textContent = '请修正候选起止时间'; continue; }
        const start_ms = Math.round(begin * 1000), end_ms = Math.round(finish * 1000);
        const originalHint = row.candidate.contact_ms;
        const contact_ms = start_ms < originalHint && originalHint < end_ms ? originalHint : null;
        row.statusLine.textContent = '正在核对触盘和接盘人…';
        try {
          const result = await api(`/api/projects/${id}/catch-agent/focus`, {method:'POST',
            headers:{'Content-Type':'application/json'},
            body:JSON.stringify({provider:provider.value, kind:row.type.value, start_ms, end_ms, contact_ms})});
          if (owner !== id) return;
          if (result.status !== 'confirmed') {
            row.statusLine.textContent = `${result.reason}。${result.evidence || ''}`;
            continue;
          }
          if (clips.some(clip => clip.catch_highlight && Math.abs(clip.catch_highlight.impact - result.effect.impact) <= .75)) {
            row.statusLine.textContent = '同一次接盘已在时间轴上';
            row.check.checked = false;
            continue;
          }
          const title = row.type.value === 'sky' ? 'Sky · 腾空接盘' : 'Layout · 飞扑接盘';
          clips.push({id:crypto.randomUUID(), title, start:result.start, end:result.end, speed:1,
            notes:result.evidence, catch_highlight:result.effect});
          dirty = true;
          added++;
          row.check.checked = false;
          row.statusLine.textContent = `已加入时间轴，触盘 ${result.effect.impact.toFixed(3)} 秒`;
        } catch (error) {
          row.statusLine.textContent = error.message;
        }
      }
      message.textContent = `已加入 ${added} / ${selection.length} 个高光。仍待确认的片段保留在列表中。`;
    } finally {
      editing = busy = false;
      render();
      controls();
    }
  };

  function clipControls() {
    for (const card of $('clips').querySelectorAll('.clip')) {
      const clip = clips[Number(card.dataset.index)], effect = clip?.catch_highlight;
      if (effect?.slow_rate == null || card.querySelector('[data-agent-effect]')) continue;
      const editor = document.createElement('details');
      editor.dataset.agentEffect = '';
      editor.innerHTML = '<summary>推进与慢放</summary><div class="clip-actions"></div>';
      for (const [key, label, minimum, maximum] of [
        ['impact', '原片触盘秒数', clip.start + .5, clip.end - .5],
        ['slow_before', '触盘前慢放秒数', .05, .30], ['slow_after', '触盘后慢放秒数', .05, .38],
        ['slow_rate', '慢放倍率', .30, 1], ['zoom', '推进倍率', 1, 5],
        ['x', '固定中心 X', 0, 1], ['y', '固定中心 Y', 0, 1]
      ]) {
        const field = document.createElement('label'), input = document.createElement('input');
        field.textContent = label + ' ';
        Object.assign(input, {type:'number', min:minimum, max:maximum, step:'any', value:effect[key], required:true});
        input.onchange = () => {
          if (key === 'impact') { input.min = clip.start + .5; input.max = clip.end - .5; }
          if (!input.reportValidity()) { input.value = effect[key]; return; }
          effect[key] = input.valueAsNumber;
          if (key === 'x' || key === 'y') delete effect.track;
          dirty = true;
          status();
        };
        field.append(input);
        editor.querySelector('div').append(field);
      }
      card.append(editor);
    }
  }

  $('clips').addEventListener('change', event => {
    if (!['start', 'end'].includes(event.target.dataset.key)) return;
    const clip = clips[Number(event.target.closest('.clip').dataset.index)], effect = clip?.catch_highlight;
    if (effect?.slow_rate == null || !validRange(clip.start, clip.end)) return;
    if (clip.start + .5 > effect.impact || clip.end - .5 < effect.impact) {
      delete clip.catch_highlight;
      notice('裁剪范围已不足以保留触盘前后画面，该片段的推进慢放已移除。');
      render();
    }
  });
  new MutationObserver(() => { refresh(); clipControls(); }).observe($('clips'), {childList:true});
  new MutationObserver(refresh).observe($('save'), {attributes:true, attributeFilter:['disabled']});
  refresh();
})();
