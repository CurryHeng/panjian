"""Source-local time ranges and project-wide highlight selection."""
from fastapi import HTTPException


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
