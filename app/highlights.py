"""Rank time windows from local video frames, without reading review annotations."""
from functools import lru_cache
from pathlib import Path
import subprocess
import uuid
from app.backtrack import apply_backtrack
from app.settings import setting

from app.motion import motion_score, player_boxes

import cv2
import imageio_ffmpeg
import numpy as np
import onnxruntime as ort


class NoHighlights(Exception):
    pass


@lru_cache(maxsize=1)
def detector():
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    options.log_severity_level = 3
    model = Path(__file__).parent / 'models' / 'nanodet.onnx'
    return ort.InferenceSession(str(model), options, providers=['CPUExecutionProvider'])


def action_hint(before, current, after):
    """Pose cues from adjacent detector samples, not verified disc contacts."""
    def upright(group, x, scale):
        nearby = [(left, top, right, bottom) for left, top, right, bottom in group
                  if bottom-top >= 16 and right-left < .85*(bottom-top)
                  and abs((left+right)/2-x) <= scale and .65*scale <= bottom-top <= 1.6*scale]
        return min(nearby, key=lambda b: abs((b[0]+b[2])/2-x), default=None)

    for left, top, right, bottom in current:
        w, h, x = right-left, bottom-top, (left+right)/2
        scale = max(w, h)
        if scale < 18:
            continue
        prev = upright(before, x, scale)
        if not prev:
            continue
        if w >= 1.3*h and abs(prev[3]-bottom) < .4*w and top-prev[1] > .25*w:
            return 'layout'
        following = upright(after, x, scale)
        if following and w < .85*h and all(
                .16*h < b[3]-bottom < .65*h and b[1]-top > .1*h for b in (prev, following)):
            return 'sky'
    return None


def frame_scores(source, disc_observations=None):
    network = detector()
    mean = np.array([103.53, 116.28, 123.675], dtype=np.float32)
    std = np.array([57.375, 57.12, 58.395], dtype=np.float32)
    command = [imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-loglevel', 'error', '-i', str(source),
               '-an', '-vf', 'fps=2,scale=416:416:force_original_aspect_ratio=decrease,pad=416:416:(ow-iw)/2:(oh-ih)/2',
               '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']
    previous = None
    previous_boxes = []
    prior_boxes = []
    scores = []
    size = 416 * 416 * 3
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        try:
            while data := process.stdout.read(size):
                frame = np.frombuffer(data, dtype=np.uint8).reshape(416, 416, 3)
                tensor = ((frame - mean) / std).transpose(2, 0, 1)[None]
                outputs = network.run(None, {network.get_inputs()[0].name: tensor})
                classes = [output for output in outputs if output.shape[-1] == 80]
                if disc_observations is not None:
                    confidence = max(float(output[0, :, 29].max()) for output in classes)
                    disc_observations.append(dict(time=len(scores)/2,confidence=confidence,source='detected',visible=confidence>=0.35))
                person = max(float(output[0, :, 0].max()) for output in classes)
                boxes = player_boxes(outputs)
                gray = cv2.cvtColor(frame, cv2.COLOR_RGB2GRAY)
                movement = 0 if previous is None else motion_score(previous, gray, previous_boxes, boxes)
                if disc_observations is not None and prior_boxes:
                    hint = action_hint(prior_boxes, previous_boxes, boxes)
                    if hint:
                        disc_observations[-2]['pose_hint'] = hint
                prior_boxes, previous, previous_boxes = previous_boxes, gray, boxes
                scores.append((person, movement, person * (0.25 + min(movement / 30, 1))))
        finally:
            process.stdout.close()
        if process.wait():
            raise ValueError('视频抽帧失败')
    return scores


def build_plan(source, duration):
    from app.turns import split_turns, plan_from_turns, proxy_events
    if setting('ZHUYING_TURN_PLAN', '1') == '0':
        frames = frame_scores(source)
        plan = plan_from_scores(frames, duration, backtrack_enabled=setting('ZHUYING_START_BACKTRACK', '1') != '0')
    else:
        observations=[]
        frames=frame_scores(source, observations)
        # Disc absence is uncertainty, never a landing or turnover event.
        uncertain=[];begin=None
        for i,obs in enumerate(observations+[dict(visible=True)]):
            if not obs['visible'] and begin is None:begin=i/2
            if obs['visible'] and begin is not None:
                uncertain.append(dict(start=begin,end=min(duration,i/2),source='proxy',kind='disc_unobserved',
                                      reason='未检出飞盘，盘可能在画外或检测漏失，不据此结束回合'))
                begin=None
        events=proxy_events(frames,duration)
        turns=split_turns(events,duration,uncertain)
        plan=plan_from_turns(turns,duration,frames,speed_ramp=setting('ZHUYING_SPEED_RAMP', '1')!='0')
        plan['pose_hints'] = [{'time': o['time'], 'kind': o.pop('pose_hint')}
                              for o in observations if 'pose_hint' in o]
        from app.evaluation import fingerprint
        plan['source_sha256']=fingerprint(source)
        plan['disc_evidence']=dict(source='detected',class_index=29,threshold=0.35,sampled_frames=len(observations),
                                   detected_frames=sum(o['visible'] for o in observations),
                                   longest_no_detection_seconds=max((u['end']-u['start'] for u in uncertain),default=0),
                                   recall=None,recall_reason='没有独立可见性标注，检出覆盖不等于召回率',
                                   boundary_mode='activity_proxy',observations=observations)
    plan['motion_method'] = 'player_area_camera_compensated_v1'
    plan['transition_motion'] = [round(float(row[1]), 2) for row in frames]
    return plan


def plan_from_scores(frames, duration, backtrack_enabled=True):
    width = min(12, len(frames))  # Six seconds at two samples per second.
    windows = []
    for index in range(len(frames) - width + 1) if width else ():
        section = frames[index:index + width]
        if max(p for p, _, _ in section) < 0.35 or np.mean([m for _, m, _ in section]) < 1:
            continue
        start = index / 2
        end = min(duration, start + width / 2)
        if end > start:
            windows.append((float(np.mean([s for _, _, s in section])), start, end))
    if not np.isfinite(duration) or duration <= 0:
        raise ValueError('视频时长必须为正数')
    selected = []
    limit = min(6, max(1, round(duration / 15)))
    best = max(windows)[0] if windows else 0
    for score, start, end in sorted(windows, reverse=True):
        if score < 0.7 * best:
            break
        if all(end <= a or start >= b for a, b in selected):
            selected.append((start, end))
        if len(selected) >= limit:
            break
    scores = {(s, e): score for score, s, e in windows}
    candidates = [dict(start=s, end=e, score=scores[s, e]) for s, e in sorted(selected)]
    tail = dict(start=max(0, duration - 10), end=duration,
                reason='recording_habit_tail', semantic_event_verified=False)
    intervals = [(max(0, s - 2), min(duration, e + 2), 'model')
                 for s, e in selected]
    intervals.append((tail['start'], tail['end'], 'recording_habit_tail'))
    merged = []
    for start, end, reason in sorted(intervals):
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
            merged[-1][2].add(reason)
        else:
            merged.append([start, end, {reason}])
    clips = []
    provenance = []
    for i, (start, end, reasons) in enumerate(merged, 1):
        notes = []
        if 'model' in reasons:
            notes.append('人物框内运动量推荐（按人物大小归一化，尝试补偿镜头运动），前后各留至多2秒')
        if 'recording_habit_tail' in reasons:
            notes.append('含原片末尾10秒（不足10秒取全片），按拍摄习惯保留，非精彩识别结论')
        clip = dict(id=uuid.uuid4().hex, start=start, end=end,
                    title=f'片段 {i}', notes='；'.join(notes))
        clips.append(clip)
        provenance.append(dict(clip_id=clip['id'], reasons=sorted(reasons)))
    plan = dict(schema_version=2, strategy='person_motion_windows_v3_tail',
                source_duration=duration, sample_fps=2,
                padding_before=2, padding_after=2, candidates=candidates,
                tail_preservation=tail, clip_provenance=provenance,
                recommendation_status='model_and_tail' if selected else 'tail_only',
                clips=clips, semantic_event_verified=False,
                boundary_policy='clamp_then_merge_overlaps_chronologically')
    return apply_backtrack(plan, frames, enabled=backtrack_enabled)



def recommend(source, duration):
    return build_plan(source, duration)['clips']
