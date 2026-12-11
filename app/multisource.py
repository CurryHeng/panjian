"""Source-local time ranges and project-wide highlight selection."""
from fastapi import HTTPException

from app.media import output_timeline
from app.transitions import plan_transitions


def validate_sources(project, clips):
    sources = project.get('sources', [project])
    by_id = {s.get('source_id'): s for s in sources}
    for clip in clips:
        if 'sources' in project and len(sources) == 1:
            clip.setdefault('source_id', sources[0]['source_id'])
        source = by_id.get(clip.get('source_id'))
        if source is None:
            raise HTTPException(422, '片段缺少来源或素材不属于当前项目')
        if not 0 <= clip['start'] < clip['end'] <= source['duration']:
            raise HTTPException(422, '片段需满足：0 ≤ 起点 < 终点 ≤ 视频时长')


def select_batch(sources, plans, target):
    """Rank complete clips; never treat a recording tail alone as model evidence."""
    order = {s['source_id']: i for i, s in enumerate(sources)}
    motion = {sid: p['transition_motion'] for sid, p in plans.items() if 'transition_motion' in p}
    rows = []
    for sid, plan in plans.items():
        for clip in plan['clips']:
            score = max((w['score'] for w in plan['candidates']
                         if clip['start'] <= w['start'] and w['end'] <= clip['end']), default=None)
            rows.append(dict(clip=dict(clip, source_id=sid), score=score, decision='tail_only'))

    def position(c):
        return order[c['source_id']], c['start']

    def measure(clips):
        edges = plan_transitions(clips, motion)
        timeline = output_timeline(clips, edges)
        return edges, timeline[-1]['output_end'] if timeline else 0

    ranked = sorted((r for r in rows if r['score'] is not None),
                    key=lambda r: (-r['score'], position(r['clip'])))
    chosen = []
    # Reserve a first pass for distinct sources. If a long candidate cannot fit,
    # a shorter candidate from that same source may still enter this pass.
    represented = set()
    repeats = []
    for row in ranked:
        sid = row['clip']['source_id']
        if sid in represented:
            repeats.append(row)
            continue
        trial = sorted(chosen + [row['clip']], key=position)
        if len(chosen) < 100 and measure(trial)[1] <= target + 1e-8:
            chosen = trial
            represented.add(sid)
            row['decision'] = 'selected'
        else:
            row['decision'] = 'clip_limit' if len(chosen) >= 100 else 'over_budget'
    for row in repeats:
        if len(chosen) >= 100:
            row['decision'] = 'clip_limit'
            continue
        trial = sorted(chosen + [row['clip']], key=position)
        if measure(trial)[1] <= target + 1e-8:
            chosen = trial
            row['decision'] = 'selected'
        else:
            row['decision'] = 'over_budget'
    if ranked and not chosen:
        ranked[0]['decision'] = 'keep_whole'
        chosen = [ranked[0]['clip']]
    edges, duration = measure(chosen)
    return dict(schema_version=4, strategy='global_motion_diverse', sources=sources, plans=plans,
                target=target, decisions=rows, clips=chosen, transitions=edges,
                estimated_duration=duration, semantic_event_verified=False)
