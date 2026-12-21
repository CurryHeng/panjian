"""Run both NanoDet passes on local source files and export a benchmark draft."""
import argparse
import csv
import json
import subprocess
import time
from pathlib import Path

import cv2
import imageio_ffmpeg
import numpy as np

from app.evaluation import fingerprint
from app.highlights import detector, frame_scores, plan_from_scores
from app.media import probe
from app.motion import motion_with_subject, object_boxes, player_boxes
from app.quality import inspect_export
from app.speed import catch_sections
from app.subject_tracking import validate_subject
from app.timeline import _layout, arrange_draft, render_draft
from app.visual_review import ChatCompletionsReviewer, QwenReviewer, ReviewError


REVIEW_FPS = 10
DISC_THRESHOLD = 0.35
CLIPS_PER_SOURCE = 2
SIZE = 416
MEAN = np.array([103.53, 116.28, 123.675], dtype=np.float32)
STD = np.array([57.375, 57.12, 58.395], dtype=np.float32)


def predict(rgb):
    model = detector()
    tensor = ((rgb - MEAN) / STD).transpose(2, 0, 1)[None]
    return model.run(None, {model.get_inputs()[0].name: tensor})


def review_frames(source, start, end, canvas):
    width, height = canvas
    command = [imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-v', 'error', '-ss', str(start),
               '-t', str(end - start), '-i', str(source), '-an',
               '-vf', f'fps={REVIEW_FPS},scale={width}:{height}', '-pix_fmt', 'rgb24',
               '-f', 'rawvideo', '-']
    frame_bytes = width * height * 3
    with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
        while data := process.stdout.read(frame_bytes):
            if len(data) != frame_bytes:
                raise ValueError('复核抽帧输出不完整')
            yield np.frombuffer(data, np.uint8).reshape(height, width, 3)
        if process.wait():
            raise ValueError('复核抽帧失败')


def inspect_frame(frame):
    height, width = frame.shape[:2]
    ratio = SIZE / max(width, height)
    small_w, small_h = round(width * ratio), round(height * ratio)
    xpad, ypad = (SIZE - small_w) // 2, (SIZE - small_h) // 2
    padded = np.zeros((SIZE, SIZE, 3), np.uint8)
    padded[ypad:ypad + small_h, xpad:xpad + small_w] = cv2.resize(frame, (small_w, small_h))
    outputs = predict(padded)
    players = player_boxes(outputs)
    source_players = [
        ((left - xpad) / ratio, (top - ypad) / ratio, (right - xpad) / ratio, (bottom - ypad) / ratio)
        for left, top, right, bottom in players
    ]
    gray = cv2.cvtColor(padded, cv2.COLOR_RGB2GRAY)
    detections = []
    side = min(width, height)
    for x, y in dict.fromkeys(((0, 0), ((width-side)//2, (height-side)//2), (width-side, height-side))):
        tile = cv2.resize(frame[y:y+side, x:x+side], (SIZE, SIZE))
        for (left, top, right, bottom), score in object_boxes(predict(tile), 29, DISC_THRESHOLD):
            cx = x + (left + right) * side / (2 * SIZE)
            cy = y + (top + bottom) * side / (2 * SIZE)
            detections.append((cx, cy, score))
    # Several crops may see the same disc. Retain the strongest observation per location.
    discs = []
    for disc in sorted(detections, key=lambda item: -item[2]):
        if all(np.hypot(disc[0]-other[0], disc[1]-other[1]) >= 10 for other in discs):
            discs.append(disc)
    return gray, players, source_players, discs


def relative_disc(disc, player):
    left, top, right, bottom = player
    height = bottom - top
    return ((disc[0] - (left + right) / 2) / height, (disc[1] - top) / height)


def near_player(pair):
    x, y = pair
    return abs(x) <= 0.55 and -0.25 <= y <= 0.85


def contact_candidates(rows):
    """Require an approaching disc observation and three consistent player-relative observations."""
    contacts = []
    for before, first, second, third in zip(rows, rows[1:], rows[2:], rows[3:]):
        if not before['discs'] or not all(row['discs'] and row['players'] for row in (first, second, third)):
            continue
        for disc in first['discs']:
            for player in first['players']:
                relative = relative_disc(disc, player)
                if not near_player(relative):
                    continue
                height = player[3] - player[1]
                if not any(not near_player(relative_disc(previous, player))
                           and np.hypot(previous[0]-disc[0], previous[1]-disc[1]) <= height * 2
                           for previous in before['discs']):
                    continue
                votes = [disc[2]]
                for row in (second, third):
                    scores = [d[2] for p in row['players'] for d in row['discs']
                              if abs(p[0]-player[0]) <= height * 0.75
                              and abs(p[1]-player[1]) <= height * 0.65
                              and np.linalg.norm(np.subtract(relative_disc(d, p), relative)) <= 0.28]
                    if scores:
                        votes.append(max(scores))
                if len(votes) == 3:
                    contacts.append((first['source_ms'], float(np.mean(votes)), tuple(player)))
    return sorted(set(contacts))


def review(source, candidate, canvas):
    rows, previous, previous_players = [], None, []
    start, end = candidate['start_ms'], candidate['end_ms']
    for index, frame in enumerate(review_frames(source, start / 1000, end / 1000, canvas)):
        gray, players, source_players, discs = inspect_frame(frame)
        movement, subject = 0, None
        if previous is not None:
            movement, subject = motion_with_subject(previous, gray, previous_players, players)
        rows.append(dict(source_ms=start + round(index * 1000 / REVIEW_FPS),
                         movement=round(movement, 3), players=source_players, discs=discs,
                         motion_subject=source_players[subject] if subject is not None else None))
        previous, previous_players = gray, players
    if not rows:
        raise ValueError('复核窗口没有可解码帧')
    motion = np.convolve([r['movement'] for r in rows], np.ones(5) / 5, mode='same')[:len(rows)]
    peak = int(np.argmax(motion))
    contacts = contact_candidates(rows)
    contact = max(contacts, key=lambda item: item[1], default=None)
    anchor = contact[0] if contact else rows[peak]['source_ms']
    subjects = [row for row in rows if row['motion_subject']]
    subject_row = min(subjects, key=lambda row: (abs(row['source_ms'] - anchor), -row['movement']), default=None)
    subject = subject_row['motion_subject'] if subject_row else None
    if contact:
        subject = contact[2]
    focus = focus_for_box(subject, canvas)
    return dict(**candidate, frames=len(rows), disc_frames=sum(bool(r['discs']) for r in rows),
                contact_candidates=[dict(source_ms=ms, score=round(score, 4)) for ms, score, _ in contacts],
                evidence='disc_approach_and_proximity' if contact else 'player_motion_only',
                action_type='unknown', possession='unknown', peak_motion=round(float(motion[peak]), 3),
                anchor_ms=anchor, focus=focus, observation_canvas=canvas, observations=rows)


def focus_for_box(box, canvas):
    if box is None:
        return None
    left, top, right, bottom = box
    width, height = canvas
    # Keep the player and some nearby context inside the zoomed frame.
    return dict(x=round(float(np.clip((left + right) / (2 * width), 0, 1)), 4),
                y=round(float(np.clip((top + bottom) / (2 * height), 0, 1)), 4),
                zoom=round(float(np.clip(height / ((bottom - top) * 2.15), 2, 4.55)), 2))


def make_clip(item):
    win_start, win_end, anchor = (item[key] for key in ('start_ms', 'end_ms', 'anchor_ms'))
    start = min(max(win_start, anchor - 1150), max(win_start, win_end - 2400))
    end = min(win_end, start + 2400)
    if end - start < 1000 or item['focus'] is None:
        raise ValueError('推进慢放需要可定位的人物和至少一秒的片段')
    effect_center = min(max(anchor, start + 500), end - 500)
    sections = catch_sections(dict(start=0, end=(end - start) / 1000,
                                   catch_highlight=dict(impact=(effect_center - start) / 1000)), 1)
    disc_evidence = item['evidence'] == 'disc_approach_and_proximity'
    return dict(asset_id=item['asset_id'], title=item['candidate_id'], source_in_ms=start, source_out_ms=end,
                focus_highlight=dict(impact_ms=effect_center, **item['focus']),
                speed_segments=[dict(source_in_ms=start + round(s['start'] * 1000),
                                     source_out_ms=start + round(s['end'] * 1000), rate=s['speed'])
                                for s in sections],
                recommendation=dict(status='candidate', reason='检测到飞盘接近人物并连续邻近'
                                    if disc_evidence else '连续帧中人物运动峰值靠前，按动作候选保留'))


def make_api_clip(item):
    result = item.get('api_review') or {}
    action = result.get('action_type')
    anchor = result.get('contact_ms')
    box = result.get('subject_box')
    if action not in ('sky', 'layout') or result.get('possession') != 'caught':
        return None
    if anchor is None or not box:
        item['subject_validation'] = dict(status='missing_api_location')
        return None
    if not item['start_ms'] + 500 <= anchor <= item['end_ms'] - 500:
        item['subject_validation'] = dict(status='insufficient_effect_context')
        return None
    validation = validate_subject(item.get('observations'), item.get('observation_canvas'), anchor, box)
    item['subject_validation'] = validation
    if validation['status'] != 'matched':
        return None
    clip = make_clip(dict(item, anchor_ms=anchor, focus=focus_for_box(validation['subject_box'], (1, 1))))
    clip['catch_highlight'] = dict(clip.pop('focus_highlight'), kind=action)
    clip['recommendation'] = dict(status='candidate', reason='视觉模型复核，人物位置经本地连续帧校验：' + result['reason'])
    return clip


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')


def run(paths, output, *, reviewer=None):
    output.mkdir(parents=True, exist_ok=True)
    sources = {f'match_{index}': path.resolve() for index, path in enumerate(paths, 1)}
    started = time.perf_counter()
    reviewed, assets, source_details = [], [], {}
    for asset_id, source in sources.items():
        info = probe(source)
        duration = info['duration']
        assets.append(dict(id=asset_id, kind='video', duration_ms=round(duration * 1000)))
        source_details[asset_id] = dict(file=source.name, sha256=fingerprint(source))
        frames = frame_scores(source)
        windows = plan_from_scores(frames, duration, backtrack_enabled=False)['candidates']
        ratio = min(1, 1280 / max(info['width'], info['height']))
        canvas = round(info['width'] * ratio), round(info['height'] * ratio)
        for index, window in enumerate(windows, 1):
            start, end = round(window['start'] * 1000), round(window['end'] * 1000)
            coarse = frames[start // 500:(end + 499) // 500]
            candidate = dict(candidate_id=f'{asset_id}_{index:02d}', asset_id=asset_id, start_ms=start, end_ms=end,
                             screen_score=round(sum(row[2] for row in coarse) / len(coarse), 5))
            result = review(source, candidate, canvas)
            if reviewer:
                try:
                    result['api_review'] = reviewer.review(
                        source, start, end, source_size=(info['width'], info['height']))
                except ReviewError as exc:
                    result['api_error'] = str(exc)
            reviewed.append(result)
            status = result.get('api_error')
            if result.get('api_review'):
                api_review = result['api_review']
                status = f"API {api_review['action_type']}/{api_review['possession']}"
            print(candidate['candidate_id'], start, end, result['disc_frames'], result['evidence'],
                  *([status] if status else []), flush=True)

    for asset_id in sources:
        group = [r for r in reviewed if r['asset_id'] == asset_id]
        group.sort(key=lambda r: (bool(r['contact_candidates']), r['peak_motion'], r['screen_score']), reverse=True)
        remaining = CLIPS_PER_SOURCE
        for rank, item in enumerate(group, 1):
            item['review_rank'] = rank
            has_effect_context = item['focus'] is not None and item['end_ms'] - item['start_ms'] >= 1000
            item['selected'] = remaining > 0 and has_effect_context
            if item['selected']:
                remaining -= 1

    ordered = sorted(reviewed, key=lambda item: (item['asset_id'], item['start_ms']))
    clips = []
    for item in ordered:
        if reviewer:
            clip = make_api_clip(item)
            item['api_selected'] = clip is not None
            item['api_location_check'] = item.get('subject_validation', {}).get('status', 'not_applicable')
            if 'subject_validation' in item:
                print(item['candidate_id'], '人物定位校验', item['api_location_check'], flush=True)
            result = item.get('api_review') or {}
            for key in ('action_type', 'possession', 'contact_ms'):
                item[f'api_{key}'] = result.get(key)
        else:
            clip = make_clip(item) if item['selected'] else None
        if clip is None:
            continue
        clips.append(clip)
        item['edit_in_ms'] = clip['source_in_ms']
        item['edit_out_ms'] = clip['source_out_ms']
        highlight = clip.get('catch_highlight') or clip['focus_highlight']
        item['effect_center_ms'] = highlight['impact_ms']
        item['zoom'] = highlight['zoom']
    report = dict(sources=source_details, screening_fps=2, review_fps=REVIEW_FPS, disc_threshold=DISC_THRESHOLD,
                  clips_per_source=CLIPS_PER_SOURCE, processing_seconds=round(time.perf_counter()-started, 2),
                  candidates=reviewed)
    if reviewer:
        report['api_model'] = reviewer.model
    write_json(output / 'local-review.json', report)
    write_json(output / 'media-bindings.json', {key: str(path) for key, path in sources.items()})
    fields = ['candidate_id', 'asset_id', 'start_ms', 'end_ms', 'screen_score', 'frames', 'disc_frames',
              'evidence', 'action_type', 'possession', 'peak_motion', 'anchor_ms', 'review_rank', 'selected',
              'edit_in_ms', 'edit_out_ms', 'effect_center_ms', 'zoom']
    with (output / 'api-comparison.csv').open('w', encoding='utf-8-sig', newline='') as file:
        api_fields = ['api_action_type', 'api_possession', 'api_contact_ms', 'api_selected', 'api_location_check', 'api_error',
                      'label_action_type', 'label_possession', 'label_contact_ms']
        writer = csv.DictWriter(file, fieldnames=fields + api_fields, extrasaction='ignore')
        writer.writeheader()
        writer.writerows(reviewed)
    if not clips:
        message = '初筛没有选出候选片段'
        if reviewer and reviewed:
            successful = sum('api_review' in item for item in reviewed)
            if successful:
                pending = sum('subject_validation' in item for item in reviewed)
                message = (f'API 成功复核 {successful}/{len(reviewed)} 个候选，'
                           f'{pending} 个 Sky 或 Layout 待确认，暂无片段通过自动出片条件')
            else:
                errors = '；'.join(dict.fromkeys(item['api_error'] for item in reviewed))
                message = f'{len(reviewed)} 个候选的 API 复核均失败：{errors}'
        raise SystemExit(message + '，报告已保存')
    draft = arrange_draft('api-review-demo' if reviewer else 'local-nanodet-demo', 0, assets, clips)
    write_json(output / 'highlights.timeline.json', draft)
    video = render_draft(draft, sources, output / 'highlights.mp4')
    _, length = _layout(draft)
    quality = inspect_export(video, [dict(start=0, end=length / 1000)], expect_audio=True)
    write_json(output / 'export-check.json', quality)
    print('Export:', quality['status'], quality.get('duration'), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('sources', type=Path, nargs='+')
    parser.add_argument('--output', type=Path)
    reviewers = {'qwen': QwenReviewer, 'compatible': ChatCompletionsReviewer}
    parser.add_argument('--review-api', choices=reviewers, help='调用外部多图视觉模型复核本地候选')
    parser.add_argument('--check-api', action='store_true', help='只发送第一份素材开头的几张画面，检查接口是否可用')
    args = parser.parse_args()
    if args.check_api and not args.review_api:
        parser.error('--check-api 需要 --review-api')
    if not args.check_api and not args.output:
        parser.error('生成 Demo 需要 --output')
    try:
        reviewer = reviewers[args.review_api].from_environment() if args.review_api else None
    except ReviewError as exc:
        parser.error(str(exc))
    if args.check_api:
        source = args.sources[0]
        info = probe(source)
        try:
            reviewer.review(source, 0, min(1000, round(info['duration'] * 1000)),
                            source_size=(info['width'], info['height']))
        except ReviewError as exc:
            parser.exit(1, f'{exc}\n')
        print(f'视觉复核接口可用（{reviewer.model}）')
    else:
        run(args.sources, args.output, reviewer=reviewer)
