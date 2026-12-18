const EditorModel = (() => {
  // During an overlap the preview keeps the outgoing shot until its end.
  function spans(plan) {
    return plan.map((shot,i) => [plan[i-1]?.outputEnd ?? 0, shot.outputEnd]);
  }

  function trim(clip, edge, delta, duration) {
    if (clip.speed_plan?.length || clip.catch_highlight) return null;
    const value = Math.round((clip[edge] + delta * (clip.speed ?? 1)) * 100) / 100;
    const min = Math.min(0.1, clip.end - clip.start);
    return edge === 'start' ? Math.max(0, Math.min(clip.end - min, value))
      : Math.min(duration, Math.max(clip.start + min, value));
  }

  function moveClip(items, from, to) {
    const result = items.slice();
    result.splice(to, 0, ...result.splice(from, 1));
    return result;
  }

  function evidence(clip) {
    if (clip.catch_highlight) return '手动标记 · 推进慢放';
    const labels = {proxy:'活动变化推断 · 盘权待核对', assumed:'规则推定 · 待核对', detected:'检测线索 · 候选回合'};
    if (labels[clip.source]) return labels[clip.source];
    const reasons = [];
    if (clip.notes?.includes('人物框内运动量推荐')) reasons.push('人物运动量推荐');
    if (clip.notes?.includes('按拍摄习惯保留')) reasons.push('片尾规则保留');
    return reasons.join(' · ');
  }
  return {spans,trim,moveClip,evidence};
})();
if (typeof module !== 'undefined') module.exports = EditorModel;
