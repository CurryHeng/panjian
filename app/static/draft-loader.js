// The only conversion from v1 source milliseconds to the editor's seconds.
function loadDraft(draft, projectId, revision, assets) {
  const check = ok => { if (!ok) throw new Error('草稿的素材、时间或效果与当前项目不兼容，已保留原有编辑。'); };
  if (draft.project_id !== projectId || draft.base_revision !== revision)
    throw new Error('项目版本已变化，请重新生成草稿。');
  check(draft.schema_version === 1 && draft.draft_id);
  const {tracks,transitions=[]} = draft.timeline;
  const known = new Map(assets.map(a=>[a.id,a]));
  const ids = new Set();
  function range(c,kind) {
    const source = known.get(c.asset_id);
    check(typeof c.id==='string' && c.id.length && c.id.length<=80 && !ids.has(c.id) && source?.kind===kind);
    check(c.title==null || (typeof c.title==='string' && c.title.length<=200));
    const reason=c.recommendation?.reason;
    check(reason==null || (typeof reason==='string' && reason.length<=4000));
    ids.add(c.id);
    const {source_in_ms:a,source_out_ms:b,timeline_start_ms:t}=c;
    check([a,b,t].every(Number.isSafeInteger) && a>=0 && b>a && b<=source.duration_ms && t>=0);
    check(c.gain==null || (Number.isFinite(c.gain) && c.gain>=0 && c.gain<=1));
    return [a,b];
  }
  const videos=tracks.filter(t=>t.kind==='video'), audio=tracks.filter(t=>t.kind==='audio');
  check(videos.length===1 && audio.length<=1 && tracks.length===1+audio.length);
  const items=videos[0].clips, cuts=[];
  check(items.length && items.length<=100);
  let cursor=0, previousDuration=0, used=0;
  const clips=items.map((c,i)=>{
    const [a,b]=range(c,'video');
    const speed=c.speed??1;
    check(Number.isFinite(speed) && speed>=.5 && speed<=2);
    const clip={id:c.id,source_id:c.asset_id,start:a/1000,end:b/1000,speed,gain:c.gain??1,
      title:c.title||'待选片段',notes:c.recommendation?.reason||''};
    let duration=(b-a)/speed;
    if (c.speed_segments) {
      let point=a;
      duration=0;
      check(c.speed_segments.length<=64);
      clip.speed_plan=c.speed_segments.map(s=>{
        const end=s.source_out_ms;
        check(s.source_in_ms===point && Number.isSafeInteger(end) && end>point &&
              Number.isFinite(s.rate) && s.rate>=.3 && s.rate<=2);
        const part={start:point/1000,end:end/1000,speed:s.rate,source:'detected',reason:'草稿分段变速'};
        duration+=(end-point)/(speed*s.rate);
        point=end;
        return part;
      });
      check(point===b);
    }
    const h=c.catch_highlight || c.focus_highlight;
    if (h) {
      check(!(c.catch_highlight && c.focus_highlight) && Number.isSafeInteger(h.impact_ms) &&
        h.impact_ms>=a && h.impact_ms<b && [h.x,h.y].every(n=>Number.isFinite(n)&&n>=0&&n<=1) &&
        Number.isFinite(h.zoom) && h.zoom>=1.25 && h.zoom<=5);
      if (c.catch_highlight) check(['sky','layout'].includes(h.kind));
      const kind=h.kind??'focus';
      check(['sky','layout','focus'].includes(kind));
      // Unlike legacy catch_highlight this never synthesizes a second speed ramp.
      clip.focus_highlight={kind,impact:h.impact_ms/1000,x:h.x,y:h.y,zoom:h.zoom};
      if (h.track) {
        check(Array.isArray(h.track) && h.track.length>=2 && h.track.length<=7);
        clip.focus_highlight.track=h.track.map((p,i)=>{
          check(Number.isSafeInteger(p.time_ms) && p.time_ms>=0 && p.time_ms<=known.get(c.asset_id).duration_ms &&
            (!i || p.time_ms>h.track[i-1].time_ms) && [p.x,p.y].every(n=>Number.isFinite(n)&&n>=0&&n<=1));
          return {time:p.time_ms/1000,x:p.x,y:p.y};
        });
      }
      if ([h.slow_before,h.slow_after,h.slow_rate].some(n=>n!=null)) {
        check(h.slow_before>=.05 && h.slow_before<=.3 && h.slow_after>=.05 && h.slow_after<=.38 &&
              h.slow_rate>=.3 && h.slow_rate<=1);
        Object.assign(clip.focus_highlight,{slow_before:h.slow_before,slow_after:h.slow_after,slow_rate:h.slow_rate});
      }
    }
    if (i) {
      const left=items[i-1].id;
      const edge=transitions.find(t=>t.left_clip_id===left && t.right_clip_id===c.id);
      if (edge) used++;
      const effect=edge?.effect??'cut';
      check(['cut','fade'].includes(effect));
      const frames=Math.floor(Math.min(300,previousDuration/2,duration/2)*.03+1e-8);
      const overlap=effect==='fade'?Math.round(frames*1000/30):0;
      check((effect==='cut'||frames>=2) && (edge?.duration_ms??0)===overlap);
      cuts.push({left,right:c.id,override:effect,duration:overlap/1000});
      cursor-=overlap;
    }
    check(c.timeline_start_ms===cursor);
    cursor+=Math.round(duration);
    previousDuration=duration;
    return clip;
  });
  check(used===transitions.length);
  let music=null;
  if (audio[0]?.clips.length) {
    const [bgm]=audio[0].clips;
    const [a,b]=range(bgm,'audio');
    check(!bgm.catch_highlight && !bgm.focus_highlight && !bgm.speed_segments);
    check(audio[0].clips.length===1 && bgm.timeline_start_ms===0 && b-a===cursor && (bgm.speed??1)===1);
    music={music_id:bgm.asset_id,start:a/1000,music_volume:bgm.gain??1,
      original_volume:1,fade_in:0,fade_out:0};
  }
  return {clips,cuts,music};
}
if (typeof module!=='undefined') module.exports={loadDraft};
