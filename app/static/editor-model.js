const EditorModel = (() => {
  // During an overlap the preview keeps the outgoing shot until its end.
  function spans(plan) {
    return plan.map((shot,i) => [plan[i-1]?.outputEnd ?? 0, shot.outputEnd]);
  }

  function trim(clip, edge, delta, duration) {
    if (clip.catch_highlight) return null;
    // Drag distance is in output seconds. Traverse the ramp from the grabbed edge.
    const sections = clip.speed_plan?.length ? clip.speed_plan : [{...clip,speed:1}];
    const ordered = edge === 'start' ? sections : [...sections].reverse();
    let remaining = Math.abs(delta) * (clip.speed ?? 1);
    let distance = 0;
    const inward = edge === 'start' ? delta > 0 : delta < 0;
    for (const section of ordered) {
      const seconds = (section.end - section.start) / section.speed;
      if (!inward || remaining <= seconds || section === ordered.at(-1)) {
        distance += remaining * section.speed;
        break;
      }
      distance += section.end - section.start;
      remaining -= seconds;
    }
    const value = Math.round((clip[edge] + Math.sign(delta) * distance) * 100) / 100;
    const min = Math.min(0.1, clip.end - clip.start);
    return edge === 'start' ? Math.max(0, Math.min(clip.end - min, value))
      : Math.min(duration, Math.max(clip.start + min, value));
  }

  // Keep the original speed at each retained source instant. Extend the nearest
  // section when the user includes material outside the recommended range.
  function resizeRamp(sections, start, end) {
    return sections.map((section,i) => ({
      ...section,
      start: i === 0 ? start : Math.max(start,section.start),
      end: i === sections.length-1 ? end : Math.min(end,section.end)
    })).filter(section => section.end > section.start);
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
    if (clip.notes?.includes('人物框内运动量推荐') || clip.notes?.includes('人物与运动量推荐')) reasons.push('人物运动量推荐');
    if (clip.notes?.includes('按拍摄习惯保留')) reasons.push('片尾规则保留');
    return reasons.join(' · ');
  }
  function replaceSource(clip, source) {
    if (!source?.source_id || !Number.isFinite(source.duration) || source.duration<=0 ||
        !(clip.end>clip.start)) throw new Error('请检查替换素材和片段时长');
    return {id:clip.id,source_id:source.source_id,start:0,
      end:Math.min(source.duration,clip.end-clip.start),title:source.name.slice(0,200),
      notes:'',speed:clip.speed??1,gain:clip.gain??1};
  }

  function clearLostFocus(clip) {
    const focus=clip.focus_highlight;
    if (!focus || (focus.impact>=clip.start && focus.impact<clip.end)) return false;
    delete clip.focus_highlight;
    if (!clip.speed_plan?.some(section=>section.source==='manual')) delete clip.speed_plan;
    return true;
  }
  // Alignment is in original seconds. Only playback uses compact output seconds.
  function sourceAxis(sources, items) {
    let duration=0;
    const tracks=sources.map(source=>{
      const start=duration;
      duration+=source.duration;
      return {source,start,end:duration};
    });
    const offset=c=>tracks.find(t=>t.source.source_id===c.source_id)?.start ?? 0;
    const blocks=items.map(c=>({start:offset(c)+c.start,end:offset(c)+c.end}));
    const ends=[];
    for (const block of [...blocks].sort((a,b)=>a.start-b.start)) {
      const row=ends.findIndex(end=>end<=block.start);
      block.row=row<0?ends.length:row;
      ends[block.row]=block.end;
    }
    return {tracks,blocks,duration,offset,rows:Math.max(1,ends.length)};
  }
  function outputAt(plan,i,sourceTime) {
    const clip=plan[i];
    const section=clip.sections.find(s=>sourceTime<s.end) ?? clip.sections.at(-1);
    const output=section.outputStart+(sourceTime-section.start)/section.speed;
    return Math.max(plan[i-1]?.outputEnd ?? 0,Math.min(clip.outputEnd,output));
  }
  return {sourceAxis,outputAt,spans,trim,resizeRamp,moveClip,evidence,replaceSource,clearLostFocus};
})();
if (typeof module !== 'undefined') module.exports = EditorModel;
