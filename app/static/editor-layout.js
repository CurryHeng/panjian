// All dimensions exclude the header, padding and the three dividers.
function fitEditorPanels(width, height, ratios = {}) {
  const clamp = (n, min, max) => Math.max(min, Math.min(Math.round(n), max));
  const size = (key, span, fallback) => {
    const ratio = ratios?.[key];
    return Number.isFinite(ratio) && ratio > 0 && ratio < 1 ? span * ratio : fallback;
  };
  const min = {library:272, inspector:264, sequence:220};
  const sides = Math.max(min.library + min.inspector, width - 364);
  let library = Math.max(min.library, Math.round(size('library', width,
    width <= 1124 ? 280 : Math.min(650, width * .32))));
  let inspector = Math.max(min.inspector, Math.round(size('inspector', width,
    width <= 1124 ? 272 : Math.min(410, width * .22))));
  // On a smaller display take space from both panels without losing saved ratios.
  if (library + inspector > sides) {
    const free = sides - min.library - min.inspector;
    const requested = library + inspector - min.library - min.inspector;
    library = min.library + Math.round(free * (library - min.library) / requested);
    inspector = sides - library;
  }
  const max = {library:sides - inspector, inspector:sides - library,
    sequence:Math.max(min.sequence, height - 356)};
  const sequence = clamp(size('sequence', height, clamp(height * .36, 250, 358)),
    min.sequence, max.sequence);
  return {min, max, sizes:{library, inspector, sequence}};
}

if (typeof module !== 'undefined') module.exports = {fitEditorPanels};
if (typeof document !== 'undefined') (function initLayout() {
  const main = document.querySelector('.editor main');
  const workspace = main.querySelector('.workspace');
  const handles = main.querySelectorAll('.splitter');
  const desktop = matchMedia('(min-width:961px)');
  const storageKey = 'zhuying.editor.layout.v1';
  let ratios = {}, layout, width, height, drag;
  try {
    ratios = {...JSON.parse(readZhuyingStorage(localStorage, storageKey))};
  } catch { /* Storage is optional in private windows. */ }

  function render() {
    const {sizes, min, max} = layout;
    main.style.setProperty('--library-w', sizes.library + 'px');
    main.style.setProperty('--inspector-w', sizes.inspector + 'px');
    main.style.setProperty('--sequence-h', sizes.sequence + 'px');
    for (const handle of handles) {
      const key = handle.dataset.panel;
      handle.setAttribute('aria-valuemin', min[key]);
      handle.setAttribute('aria-valuemax', max[key]);
      handle.setAttribute('aria-valuenow', sizes[key]);
      handle.setAttribute('aria-valuetext', sizes[key] + ' 像素');
    }
  }
  function resize() {
    if (drag) endDrag(false);
    if (!desktop.matches) return;
    const style = getComputedStyle(workspace);
    const divider = parseFloat(style.getPropertyValue('--divider'));
    width = workspace.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - divider * 2;
    height = window.innerHeight - document.querySelector('.topbar').offsetHeight - divider;
    layout = fitEditorPanels(width, height, ratios);
    render();
  }
  function adjust(key, target) {
    const {sizes, min, max} = layout;
    const value = Math.max(min[key], Math.min(max[key], Math.round(target)));
    if (value === sizes[key]) return;
    if (key !== 'sequence') {
      const other = key === 'library' ? 'inspector' : 'library';
      max[other] += sizes[key] - value;
    }
    sizes[key] = value;
    render();
  }
  function save(key, reset = false) {
    if (reset) delete ratios[key];
    else ratios[key] = layout.sizes[key] / (key === 'sequence' ? height : width);
    try { localStorage.setItem(storageKey, JSON.stringify(ratios)); } catch {}
    if (reset) resize();
  }
  function endDrag(commit) {
    const {handle, key, start, id} = drag;
    drag = null;
    handle.classList.remove('dragging');
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
    if (!commit) adjust(key, start);
    else if (start !== layout.sizes[key]) save(key);
  }
  for (const handle of handles) {
    const key = handle.dataset.panel;
    const horizontal = key === 'sequence';
    const direction = key === 'library' ? 1 : -1;
    const coordinate = e => horizontal ? e.clientY : e.clientX;
    handle.onpointerdown = e => {
      if (drag || !e.isPrimary || e.button !== 0) return;
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('dragging');
      drag = {id:e.pointerId, handle, key, origin:coordinate(e), start:layout.sizes[key]};
    };
    handle.onpointermove = e => {
      if (drag?.id === e.pointerId && drag.handle === handle)
        adjust(key, drag.start + direction * (coordinate(e) - drag.origin));
    };
    handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = e => {
      if (drag?.id === e.pointerId && drag.handle === handle) endDrag(e.type === 'pointerup');
    };
    handle.ondblclick = () => save(key, true);
    handle.onkeydown = e => {
      if (e.key === 'Escape' && drag) return endDrag(false);
      if (drag) return;
      if (e.key === 'Enter') return save(key, true);
      const arrows = horizontal ? ['ArrowUp','ArrowDown'] : ['ArrowLeft','ArrowRight'];
      if (!arrows.includes(e.key)) return;
      e.preventDefault();
      adjust(key, layout.sizes[key] + direction * (e.key === arrows[0] ? -10 : 10));
      save(key);
    };
  }
  window.addEventListener('resize', resize);
  resize();
})();
