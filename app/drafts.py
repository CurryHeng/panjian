"""Local candidate search and read-only v1 draft adapter."""
import logging
import math
import uuid
from typing import Literal
from fastapi import HTTPException
from pydantic import BaseModel, Field
from app.highlights import build_plan, NoHighlights
from app.speed import speed_sections

Action = Literal['sky', 'layout']


class Search(BaseModel):
    asset_ids: list[str] = Field(min_length=1, max_length=100)
    actions: list[Action] = Field(min_length=1, max_length=2)


class Focus(BaseModel):
    impact_ms: int = Field(strict=True, ge=0)
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    zoom: float = Field(ge=1.25, le=5)


class Candidate(BaseModel):
    id: str = Field(min_length=1, max_length=80)
    asset_id: str
    source_in_ms: int = Field(strict=True, ge=0)
    source_out_ms: int = Field(strict=True, gt=0)
    origin: Literal['manual', 'ai']
    action: Action | Literal['unknown']
    focus: Focus | None = None
    hint_ms: int | None = Field(default=None, ge=0, strict=True)


class DraftRequest(BaseModel):
    schema_version: Literal[1]
    project_id: str
    base_revision: int = Field(ge=0)
    candidates: list[Candidate] = Field(min_length=1, max_length=100)
    provider: Literal['qwen', 'ark'] | None = None


def assets(project):
    return {s.get('source_id', project['id']): s for s in project.get('sources', [project])}


def search(project, directory, request):
    sources = assets(project)
    if not set(request.asset_ids) <= sources.keys():
        raise HTTPException(422, '原片已移除，请重新选择')
    result = []
    for sid in dict.fromkeys(request.asset_ids):
        source = sources[sid]
        if source.get('kind') == 'image':
            continue
        try:
            plan = build_plan(directory / source['source_name'], source['duration'])
        except NoHighlights:
            continue
        except Exception as exc:
            logging.exception('Candidate search failed for %s', sid)
            raise HTTPException(503, '本机找片失败，可重试或人工补选') from exc
        if plan.get('recommendation_status') == 'tail_only':
            continue
        # The export budget may exclude a complete short recording. Search
        # should expose its motion candidates without claiming a verified catch.
        rows = plan['clips']
        if 'turns' in plan:
            rows = [t for t in plan['turns'] if t['motion_peak']['value'] >= 1]
        for clip in rows:
            start = round(clip['start'] * 1000)
            end = min(round(clip['end'] * 1000), int(source['duration'] * 1000))
            if end <= start:
                continue
            # Local motion is a proposal, never proof of Sky, Layout or possession.
            action = clip.get('action', 'unknown')
            if action != 'unknown' and action not in request.actions:
                continue
            key = uuid.uuid5(uuid.NAMESPACE_URL, f'{sid}/{start}/{end}').hex
            row = dict(id=key, asset_id=sid, source_in_ms=start, source_out_ms=end,
                       origin='ai', action=action)
            peak = clip.get('motion_peak', {})
            if peak.get('source') != 'assumed' and peak.get('time') is not None:
                at = round(peak['time'] * 1000)
                if start <= at < end:
                    row['peak_ms'] = at
            hints = [h for h in plan.get('pose_hints', []) if h['kind'] in request.actions
                     and start <= round(h['time'] * 1000) < end]
            if hints:
                anchor = row.get('peak_ms', (start + end) / 2)
                nearest = min(hints, key=lambda h: abs(h['time'] * 1000 - anchor))
                row['hint_ms'] = round(nearest['time'] * 1000)
                row['action_hint'] = nearest['kind']
            result.append(row)
    return dict(project_id=project['id'], candidates=result, mode='local_motion')


def check_revision(project, revision):
    if project.get('revision', 0) != revision:
        raise HTTPException(409, '项目版本已变化，已保留当前编辑。请重新打开项目后再试。')


def agent_edit(config, source, item, row):
    from app.catch_agent import plan_edit
    from app.visual_review import ReviewError

    a, b = item.source_in_ms, item.source_out_ms
    hint = item.hint_ms if item.hint_ms is not None and a < item.hint_ms < b else None
    try:
        edit = plan_edit(config, source, a, b, hint, item.action)
    except ReviewError as exc:
        return 'needs_location', str(exc)
    if edit['status'] != 'confirmed':
        return 'needs_location', edit['reason']
    effect = edit['effect']
    # The user's confirmed range is the cut. The model only supplies effects.
    start, end = a / 1000, b / 1000
    sections = speed_sections(dict(start=start, end=end, catch_highlight=effect))
    label = {'sky': 'Sky', 'layout': 'Layout'}[effect['kind']]
    row.update(source_in_ms=round(start * 1000), source_out_ms=round(end * 1000),
               title=f'{label} · {row["title"].split(" · ", 1)[1]}'[:200],
               focus_highlight=dict(kind=effect['kind'], impact_ms=round(effect['impact'] * 1000),
                                    x=effect['x'], y=effect['y'], zoom=effect['zoom'],
                                    slow_before=effect['slow_before'], slow_after=effect['slow_after'],
                                    slow_rate=effect['slow_rate'],
                                    track=[dict(time_ms=round(p['time'] * 1000), x=p['x'], y=p['y'])
                                           for p in effect['track']]),
               speed_segments=[dict(source_in_ms=round(s['start'] * 1000),
                                    source_out_ms=round(s['end'] * 1000), rate=s['speed'])
                               for s in sections])
    return 'located', edit['evidence']


def generate(project, request, *, directory=None):
    if request.project_id != project['id']:
        raise HTTPException(422, '草稿不属于当前项目')
    check_revision(project, request.base_revision)
    sources = assets(project)
    clips, results, seen, transitions = [], [], set(), []
    cursor = 0
    previous_duration = 0
    config, config_error = None, None
    if request.provider:
        from app.catch_agent import configured_model
        from app.visual_review import ReviewError

        try:
            config = configured_model(request.provider)
        except ReviewError as exc:
            config_error = str(exc)
    for item in request.candidates:
        source = sources.get(item.asset_id)
        a, b = item.source_in_ms, item.source_out_ms
        if not source or source.get('kind') == 'image' or item.id in seen or not a < b <= source['duration'] * 1000:
            raise HTTPException(422, '候选重复、已移除或范围超出原片')
        seen.add(item.id)
    for item in request.candidates:
        source = sources[item.asset_id]
        a, b = item.source_in_ms, item.source_out_ms
        label = {'unknown': '待确认', 'sky': 'Sky', 'layout': 'Layout'}[item.action]
        row = dict(id=uuid.uuid4().hex, asset_id=item.asset_id, source_in_ms=a, source_out_ms=b,
                   timeline_start_ms=cursor, title=f'{label} · {source["name"]}'[:200])
        focus = item.focus
        status, reason = 'needs_location', config_error or '未设置接盘定位'
        if focus:
            hit = focus.impact_ms
            if item.action == 'unknown' or not a + 140 < hit < b - 180:
                raise HTTPException(422, '请选择动作，并在触盘前后保留足够画面')
            row['catch_highlight'] = dict(kind=item.action, **focus.model_dump())
            bounds = [a, hit - 140, hit + 180, b]
            row['speed_segments'] = [
                dict(source_in_ms=x, source_out_ms=y, rate=r)
                for x, y, r in zip(bounds, bounds[1:], [1, 0.3, 1])]
            status, reason = 'located', '手动定位'
        elif config:
            status, reason = agent_edit(config, directory / source['source_name'], item, row)
        origin = '人工补选' if item.origin == 'manual' else ('Agent 候选' if request.provider else '本地运动候选')
        row['recommendation'] = dict(status='confirmed' if status == 'located' else 'candidate',
                                     reason=f'{origin} · {reason}' + ('，按普通片段处理' if request.provider and status != 'located' else ''))
        duration = sum((s['source_out_ms'] - s['source_in_ms']) / s['rate']
                       for s in row.get('speed_segments', [])) or (row['source_out_ms'] - row['source_in_ms'])
        if request.provider and clips:
            frames = math.floor(min(300, previous_duration / 2, duration / 2) * .03 + 1e-8)
            if frames >= 2:
                overlap = round(frames * 1000 / 30)
                transitions.append(dict(left_clip_id=clips[-1]['id'], right_clip_id=row['id'],
                                        effect='fade', duration_ms=overlap))
                cursor -= overlap
        row['timeline_start_ms'] = cursor
        results.append(dict(candidate_id=item.id, clip_id=row['id'], status=status, reason=reason))
        clips.append(row)
        cursor += math.floor(duration + .5)
        previous_duration = duration
    timeline = dict(assets=[dict(id=sid, kind='video', duration_ms=int(s['duration']*1000))
                            for sid, s in sources.items()],
                    tracks=[dict(id='video_1', kind='video', clips=clips)], transitions=transitions)
    return dict(schema_version=1, project_id=project['id'], base_revision=request.base_revision,
                draft_id=uuid.uuid4().hex, timeline=timeline, results=results)
