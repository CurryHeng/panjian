"""Source-local time ranges and project-wide highlight selection."""
import hashlib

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
    groups = []
    for sid, plan in plans.items():
        # Keep the two protected terminal turns of a fast break together.
        protected = set(plan.get('retention', {}).get('protected_turn_ids', []))
        chain = []
        peaks = {t['id']: t['motion_peak']['value'] for t in plan.get('turns', [])
                 if t['motion_peak']['source'] != 'assumed'}
        for clip in plan['clips']:
            item = dict(clip, source_id=sid)
            if 'turns' in plan:
                # Identical time ranges on different recordings share a main-branch turn ID.
                item['id'] = hashlib.sha256(f"{sid}:{clip['id']}".encode()).hexdigest()[:32]
                score = max((peaks[t] for t in clip['turn_ids'] if t in peaks), default=None)
            else:
                score = max((w['score'] for w in plan['candidates']
                             if clip['start'] <= w['start'] and w['end'] <= clip['end']), default=None)
            row = dict(clip=item, score=score, decision='tail_only')
            rows.append(row)
            if len(protected) > 1 and protected.intersection(clip.get('turn_ids', [])):
                chain.append(row)
            else:
                groups.append([row])
        if chain:
            groups.append(chain)

    def position(c):
        return order[c['source_id']], c['start']

    def measure(clips):
        edges = plan_transitions(clips, motion)
        timeline = output_timeline(clips, edges)
        return edges, timeline[-1]['output_end'] if timeline else 0

    def priority(group):
        peak = max(row['score'] for row in group if row['score'] is not None)
        return -peak, position(group[0]['clip'])

    ranked = sorted((g for g in groups if any(r['score'] is not None for r in g)), key=priority)
    chosen = []
    represented = set()
    repeats = []
    # First give each source a chance, then fill spare time with repeat sources.
    for candidates in (ranked, repeats):
        for group in candidates:
            sid = group[0]['clip']['source_id']
            if candidates is ranked and sid in represented:
                repeats.append(group)
                continue
            trial = sorted(chosen + [row['clip'] for row in group], key=position)
            if len(trial) > 100:
                decision = 'clip_limit'
            elif measure(trial)[1] > target + 1e-8:
                decision = 'over_budget'
            else:
                chosen = trial
                represented.add(sid)
                decision = 'selected'
            for row in group:
                row['decision'] = decision
    if ranked and not chosen:
        for row in ranked[0]:
            row['decision'] = 'keep_whole'
            chosen.append(row['clip'])
    edges, duration = measure(chosen)
    return dict(schema_version=4, strategy='global_motion_diverse', sources=sources, plans=plans,
                target=target, decisions=rows, clips=chosen, transitions=edges,
                estimated_duration=duration, semantic_event_verified=False)
