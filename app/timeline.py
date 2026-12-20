"""Generate and render v1 editable highlight drafts for a single video track."""
from collections import deque
from copy import deepcopy
from math import floor, isfinite
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import imageio_ffmpeg

from app import media


def _milliseconds(value):
    if type(value) is not int or value < 0:
        raise ValueError('时间必须是非负整数毫秒')
    return value


def _sections(clip):
    start = _milliseconds(clip['source_in_ms'])
    end = _milliseconds(clip['source_out_ms'])
    base = clip.get('speed', 1)
    cursor, sections = start, []
    for item in clip.get('speed_segments', [{'source_in_ms': start, 'source_out_ms': end, 'rate': 1}]):
        left = _milliseconds(item['source_in_ms'])
        right = _milliseconds(item['source_out_ms'])
        speed = base * item['rate']
        if left != cursor or not left < right <= end or not isfinite(speed) or not 0.15 <= speed <= 4:
            raise ValueError('变速区间须连续覆盖片段，有效倍速须在 0.15 至 4 之间')
        sections.append(dict(start=left / 1000, end=right / 1000, speed=speed))
        cursor = right
    if not sections or cursor != end:
        raise ValueError('片段范围无效或变速区间未覆盖片段末尾')
    return sections


def _duration_ms(sections):
    return floor(sum((s['end'] - s['start']) / s['speed'] for s in sections) * 1000 + 0.5)


def generate_draft(project_id, base_revision, sources, *, reviewed=(), limit=4, transition_ms=300):
    """Rank candidates per asset, accept reviewed selections and arrange normal clips."""
    from app.highlights import NoHighlights, frame_scores, plan_from_scores

    if limit < 1 or _milliseconds(transition_ms) < 1:
        raise ValueError('片段数量和叠化时长必须大于零')
    assets, queues = [], []
    clips = [deepcopy(clip) for clip in reviewed]
    for asset_id, path in sources.items():
        duration = media.probe(path)['duration']
        assets.append(dict(id=asset_id, kind='video', duration_ms=round(duration * 1000)))
        frames = frame_scores(path)
        candidates = plan_from_scores(frames, duration, backtrack_enabled=False)['candidates']
        ranked = []
        for item in candidates:
            start, end = round(item['start'] * 1000), round(item['end'] * 1000)
            if any(c['asset_id'] == asset_id and start < c['source_out_ms'] and end > c['source_in_ms']
                   for c in clips):
                continue
            samples = frames[start // 500:(end + 499) // 500]
            score = sum(row[2] for row in samples) / len(samples)
            ranked.append((score, start, end))
        queues.append((asset_id, deque(sorted(ranked, reverse=True))))

    # Give unused assets first pick, then take turns adding candidates from each asset.
    queues.sort(key=lambda entry: any(c['asset_id'] == entry[0] for c in clips))
    while len(clips) < limit and any(queue for _, queue in queues):
        for asset_id, queue in queues:
            if queue and len(clips) < limit:
                _, start, end = queue.popleft()
                clips.append(dict(asset_id=asset_id, source_in_ms=start, source_out_ms=end,
                                  title='比赛动作候选', recommendation=dict(
                                      status='candidate', reason='人物检测与镜头补偿后的运动量推荐')))
    if not clips:
        raise NoHighlights('素材中没有足够的人物运动候选')

    # Show activity candidates before confirmed catches while preserving order within each group.
    clips.sort(key=lambda clip: bool(clip.get('catch_highlight')))
    return arrange_draft(project_id, base_revision, assets, clips, transition_ms=transition_ms)


def arrange_draft(project_id, base_revision, assets, clips, *, transition_ms=300):
    """Place preselected clips and their transitions on an editable track."""
    clips = list(deepcopy(clips))
    if not clips or _milliseconds(transition_ms) < 1:
        raise ValueError('时间轴需要片段和正数叠化时长')
    transitions, position, previous_length = [], 0, 0
    for index, clip in enumerate(clips):
        clip['id'] = f'clip_{index + 1}'
        length = _duration_ms(_sections(clip))
        if index:
            overlap = min(transition_ms, previous_length // 2, length // 2)
            if overlap:
                transitions.append(dict(left_clip_id=clips[index - 1]['id'], right_clip_id=clip['id'],
                                        effect='fade', duration_ms=overlap))
                position -= overlap
        clip['timeline_start_ms'] = position
        position += length
        previous_length = length
    draft = dict(schema_version=1, project_id=project_id, base_revision=base_revision, draft_id=uuid4().hex,
                 timeline=dict(assets=assets, tracks=[dict(id='video_1', kind='video', clips=clips)],
                               transitions=transitions))
    _layout(draft)
    return draft


def _layout(draft):
    if draft['schema_version'] != 1:
        raise ValueError('仅支持时间轴草稿 v1')
    timeline = draft['timeline']
    tracks = [track for track in timeline['tracks'] if track['clips']]
    if len(tracks) != 1 or tracks[0]['kind'] != 'video':
        raise ValueError('此导出入口支持一条非空视频轨')
    assets = {asset['id']: asset for asset in timeline['assets']}
    clips = sorted(tracks[0]['clips'], key=lambda clip: _milliseconds(clip['timeline_start_ms']))
    if len({clip['id'] for clip in clips}) != len(clips):
        raise ValueError('时间轴片段 ID 重复')
    fades = {}
    for transition in timeline.get('transitions', []):
        pair = transition['left_clip_id'], transition['right_clip_id']
        length = _milliseconds(transition['duration_ms'])
        if pair in fades or transition['effect'] != 'fade' or not length:
            raise ValueError('叠化转场无效或重复')
        fades[pair] = length

    layout, end, previous_length = [], 0, 0
    for index, clip in enumerate(clips):
        asset = assets.get(clip['asset_id'])
        sections = _sections(clip)
        if not asset or asset['kind'] != 'video' or clip['source_out_ms'] > asset['duration_ms']:
            raise ValueError('视频素材引用或裁剪范围无效')
        length = _duration_ms(sections)
        catch = clip.get('catch_highlight')
        focus = clip.get('focus_highlight')
        if catch and focus:
            raise ValueError('片段只能指定一个镜头推进效果')
        if catch and catch['kind'] not in ('sky', 'layout'):
            raise ValueError('接盘类型无效')
        highlight = catch or focus
        if highlight and (
            not clip['source_in_ms'] <= _milliseconds(highlight['impact_ms']) < clip['source_out_ms']
            or not all(0 <= highlight[axis] <= 1 for axis in ('x', 'y'))
            or not isfinite(highlight['zoom']) or highlight['zoom'] < 1
        ):
            raise ValueError('镜头推进参数无效')
        if not 0 <= clip.get('gain', 1) <= 1:
            raise ValueError('片段音量须在 0 至 1 之间')
        overlap = fades.pop((clips[index - 1]['id'], clip['id']), 0) if index else 0
        gap = clip['timeline_start_ms'] - end
        if gap < -overlap or (overlap and (gap != -overlap or overlap * 2 > min(length, previous_length))):
            raise ValueError('片段交叠必须与相邻转场一致，且不超过较短片段时长的一半')
        layout.append((clip, sections, length, overlap, max(gap, 0)))
        end = clip['timeline_start_ms'] + length
        previous_length = length
    if fades:
        raise ValueError('转场须连接时间轴上相邻的片段')
    return layout, end


def render_draft(draft, sources, output):
    """Render the current clip positions, cuts, effects and transition edits."""
    layout, _ = _layout(draft)
    metadata = {}
    for asset_id in dict.fromkeys(clip['asset_id'] for clip, *_ in layout):
        if asset_id not in sources:
            raise ValueError(f'缺少素材文件绑定：{asset_id}')
        reader = imageio_ffmpeg.read_frames(str(sources[asset_id]))
        try:
            metadata[asset_id] = next(reader)
        finally:
            reader.close()
    output = Path(output).resolve()
    if output in {Path(path).resolve() for path in sources.values()}:
        raise ValueError('导出文件不能覆盖素材')
    output.parent.mkdir(parents=True, exist_ok=True)
    canvas = tuple(value // 2 * 2 for value in next(iter(metadata.values()))['size'])
    width, height = canvas
    scale = (f'scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,'
             f'pad={width}:{height}:(ow-iw)/2:(oh-ih)/2')
    with TemporaryDirectory(prefix='timeline-', dir=output.parent) as temporary:
        directory = Path(temporary)
        parts, lengths, edges = [], [], []
        for index, (clip, sections, length, overlap, gap) in enumerate(layout):
            if gap >= 17:  # A gap shorter than half a frame rounds to zero at 30 fps.
                blank = directory / f'gap-{index}.mp4'
                width, height = canvas
                media.run_ffmpeg(['-y', '-f', 'lavfi', '-i', f'color=s={width}x{height}:r=30',
                                  '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', gap / 1000,
                                  '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', blank])
                if parts:
                    edges.append(('cut', 0))
                parts.append(blank)
                lengths.append(gap / 1000)
            asset_id = clip['asset_id']
            info = metadata[asset_id]
            if clip['source_out_ms'] > round(info['duration'] * 1000):
                raise ValueError(f'素材文件短于裁剪范围：{asset_id}')
            highlight = clip.get('catch_highlight') or clip.get('focus_highlight')
            if highlight:
                highlight = dict(highlight, impact=highlight['impact_ms'] / 1000)
                if highlight.get('track'):
                    highlight['track'] = [dict(p, time=p['time_ms'] / 1000) for p in highlight['track']]
            segment_paths, segment_lengths = [], []
            for number, section in enumerate(sections):
                segment = directory / f'part-{index}-{number}.mp4'
                framing = media._catch_zoom_filter(highlight, section, info['size']) if highlight else ''
                media._encode_section(sources[asset_id], section, segment, framing, scale=scale,
                                      audio=bool(info.get('audio_codec')), gain=clip.get('gain', 1))
                segment_paths.append(segment)
                segment_lengths.append((section['end'] - section['start']) / section['speed'])
            part = segment_paths[0]
            if len(segment_paths) > 1:
                part = directory / f'clip-{index}.mp4'
                media._concat(segment_paths, part, segment_lengths)
            if parts:
                edges.append(('fade', overlap / 1000) if overlap else ('cut', 0))
            parts.append(part)
            lengths.append(length / 1000)
        rendered = media._transition_parts(parts, [dict(start=0, end=s) for s in lengths], edges, directory)
        durations = [length - (edges[i - 1][1] if i else 0) for i, length in enumerate(lengths)]
        assembled = directory / 'result.mp4'
        media._concat(rendered, assembled, durations)
        media.probe(assembled)
        assembled.replace(output)
    return output


def main():
    import argparse
    import json

    def read_json(path):
        return path.read_text(encoding='utf-8-sig')

    parser = argparse.ArgumentParser(description='生成和导出逐影 v1 视频轨草稿')
    commands = parser.add_subparsers(dest='command', required=True)
    generate = commands.add_parser('generate')
    generate.add_argument('manifest', type=Path, help='素材 ID 到本地文件路径的 JSON 对象')
    generate.add_argument('draft', type=Path)
    generate.add_argument('--project-id', required=True)
    generate.add_argument('--base-revision', type=int, default=0)
    generate.add_argument('--reviewed', type=Path, help='已人工复核或裁剪的片段列表')
    generate.add_argument('--limit', type=int, default=4)
    render = commands.add_parser('render')
    render.add_argument('manifest', type=Path)
    render.add_argument('draft', type=Path)
    render.add_argument('output', type=Path)
    args = parser.parse_args()
    sources = {asset_id: args.manifest.parent / path for asset_id, path in json.loads(read_json(args.manifest)).items()}
    if args.command == 'generate':
        reviewed = json.loads(read_json(args.reviewed)) if args.reviewed else []
        draft = generate_draft(args.project_id, args.base_revision, sources, reviewed=reviewed, limit=args.limit)
        args.draft.write_text(json.dumps(draft, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    else:
        render_draft(json.loads(read_json(args.draft)), sources, args.output)


if __name__ == '__main__':
    main()
