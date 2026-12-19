function catchSpeedPlan(clip) {
  const {impact} = clip.catch_highlight;
  if (!(clip.start + 0.5 <= impact && impact <= clip.end - 0.5)) {
    return [];
  }
  const cuts = [clip.start, impact - 0.38, impact - 0.14, impact + 0.18, impact + 0.42, clip.end];
  return [1, 0.65, 0.3, 0.65, 1].map((speed, i) => ({start: cuts[i], end: cuts[i + 1], speed}));
}

function catchFraming(highlight, sourceTime) {
  const smooth = value => {
    const u = Math.min(1, Math.max(0, value));
    return u * u * (3 - 2 * u);
  };
  const time = sourceTime - highlight.impact;
  const zoom = 1 + (highlight.zoom - 1) * (smooth((time + 0.46) / 0.34) - smooth((time - 0.18) / 0.28));
  const size = 1 / zoom;
  const origin = center => Math.min(1 - size, Math.max(0, center - size / 2));
  return {x: origin(highlight.x), y: origin(highlight.y), size};
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {catchSpeedPlan, catchFraming};
} else {
  (() => {
    const video = $('video'), impact = $('catch-impact'), zoom = $('catch-zoom');
    const mark = $('catch-mark'), choose = $('catch-focus'), add = $('catch-add'), message = $('catch-status');
    let projectId, focus;
    function picking(enabled) {
      choose.setAttribute('aria-pressed', String(enabled));
      video.classList.toggle('catch-focus-active', enabled);
      choose.textContent = enabled ? '取消点选' : '选择推进中心';
    }
    function refresh() {
      if (projectId !== (sourceOf()?.source_id ?? project?.id)) {
        projectId = sourceOf()?.source_id ?? project?.id;
        impact.value = '';
        focus = null;
        picking(false);
        message.textContent = '定位触盘帧，在素材画面点选球员和飞盘之间的位置。';
      }
      const ready = Boolean(sourceOf() && !busy && video.videoWidth);
      mark.disabled = choose.disabled = !ready;
      add.disabled = !ready || !focus || impact.value === '';
    }
    window.readCatchFocus = () => {
      if (!focus || !zoom.checkValidity() || !Number.isFinite(impact.valueAsNumber)) return null;
      return {...focus, impact_ms:Math.round(impact.valueAsNumber*1000),zoom:zoom.valueAsNumber};
    };
    window.clearCatchFocus = saved => {
      picking(false);
      refresh();
      focus=saved ? {x:saved.x,y:saved.y} : null;
      impact.value=saved ? saved.impact_ms/1000 : '';
      if (saved) zoom.value=saved.zoom;
      message.textContent=saved ? '可重新点选推进中心。' : '先定位触盘帧，再点选推进中心。';
      refresh();
    };
    mark.onclick = () => {
      impact.value = video.currentTime.toFixed(2);
      refresh();
    };
    impact.addEventListener('input', refresh);
    choose.onclick = () => {
      const enabled = choose.getAttribute('aria-pressed') !== 'true';
      picking(enabled);
      if (enabled) {
        video.pause();
        if (impact.value !== '' && impact.valueAsNumber <= video.duration) {
          video.currentTime = impact.valueAsNumber;
        }
      }
      message.textContent = enabled ? '请点击素材画面中的推进中心。' :
        focus ? '推进中心已选，可重新点选。' : '可在触盘帧上点选推进中心。';
    };
    video.addEventListener('click', event => {
      if (choose.getAttribute('aria-pressed') !== 'true') return;
      const rect = video.getBoundingClientRect();
      const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
      const width = video.videoWidth * scale, height = video.videoHeight * scale;
      const x = (event.clientX - rect.left - (rect.width - width) / 2) / width;
      const y = (event.clientY - rect.top - (rect.height - height) / 2) / height;
      if (x < 0 || x > 1 || y < 0 || y > 1) return;
      event.preventDefault();
      event.stopPropagation();
      focus = {x, y};
      picking(false);
      message.textContent = '推进中心已选，可添加高光。';
      refresh();
    }, true);
    add.onclick = () => {
      const hit = impact.valueAsNumber;
      if (!Number.isFinite(hit) || hit < 0.5 || hit > sourceOf().duration - 0.5) {
        message.textContent = '触盘前后各需保留至少 0.5 秒，请调整时间。';
        return;
      }
      if (!zoom.reportValidity()) return;
      const kind = $('catch-kind').value;
      const title = kind === 'sky' ? 'Sky · 腾空接盘' : 'Layout · 飞扑接盘';
      const clip = {
        source_id: activeSource ?? undefined, id: crypto.randomUUID(), title, notes: '',
        start: Math.max(0, Number((hit - 0.75).toFixed(3))),
        end: Math.min(sourceOf().duration, Number((hit + 0.85).toFixed(3))),
        speed: 1, catch_highlight: {kind, impact: hit, ...focus, zoom: zoom.valueAsNumber},
      };
      clips.push(clip);
      dirty = true;
      render();
      message.textContent = '已添加推进慢放。点击「播放混剪」查看效果。';
    };
    video.addEventListener('emptied', refresh);
    video.addEventListener('loadedmetadata', refresh);
    new MutationObserver(refresh).observe($('save'), {attributes: true, attributeFilter: ['disabled']});
    new MutationObserver(refresh).observe($('clips'), {childList: true});
    refresh();
  })();
}
