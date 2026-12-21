"""Local candidate search and user-selected catch framing."""
import math
from pathlib import Path
import subprocess

import cv2
import imageio_ffmpeg
import numpy as np

from app.highlights import frame_scores
from app.motion import motion_score

CANONICAL = 416
POSE_MODEL = Path(__file__).parent / 'models' / 'pose_landmarker_full.task'


def decode_frames(source, start=0, length=None, fps=2):
    command = [imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-v', 'error', '-ss', str(start), '-i', str(source),
               *([] if length is None else ['-t', str(length)]),
               '-an', '-vf', f'fps={fps},scale=960:-2', '-pix_fmt', 'bgr24', '-f', 'image2pipe',
               '-c:v', 'bmp', '-']
    with subprocess.Popen(command, stdout=subprocess.PIPE) as process:
        while header := process.stdout.read(14):
            length = int.from_bytes(header[2:6], 'little')
            if len(header) != 14 or header[:2] != b'BM' or length < 14:
                raise ValueError('Invalid decoded frame')
            frame = cv2.imdecode(np.frombuffer(header + process.stdout.read(length - 14), np.uint8), cv2.IMREAD_COLOR)
            if frame is None:
                raise ValueError('Incomplete decoded frame')
            yield frame
        if process.wait():
            raise ValueError('Video frame decoding failed')


def letterbox(frame, size, *, centered=False, fill=0):
    height, width = frame.shape[:2]
    scale = size / max(height, width)
    w, h = round(width * scale), round(height * scale)
    x, y = ((size - w) // 2, (size - h) // 2) if centered else (0, 0)
    result = np.full((size, size, 3), fill, dtype=np.uint8)
    result[y:y+h, x:x+w] = cv2.resize(frame, (w, h), interpolation=cv2.INTER_LINEAR)
    return result, (scale, x, y)


class PoseDetector:
    def __init__(self, path):
        import mediapipe as mp

        self.mp = mp
        vision = mp.tasks.vision
        options = vision.PoseLandmarkerOptions(
            base_options=mp.tasks.BaseOptions(model_asset_buffer=path.read_bytes()),
            num_poses=8, min_pose_detection_confidence=0.35, min_pose_presence_confidence=0.35)
        self.model = vision.PoseLandmarker.create_from_options(options)

    def detect(self, frame):
        height, width = frame.shape[:2]
        image = self.mp.Image(image_format=self.mp.ImageFormat.SRGB, data=cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
        boxes, scores = [], []
        self.poses = self.model.detect(image).pose_landmarks
        for pose in self.poses:
            points = [p for p in pose if p.visibility >= 0.35]
            if len(points) < 6:
                continue
            xs, ys = [p.x * width for p in points], [p.y * height for p in points]
            pad = (max(ys) - min(ys)) * 0.08
            boxes.append((min(xs)-pad, min(ys)-pad, max(xs)+pad, max(ys)+pad))
            scores.append(float(np.mean([p.visibility for p in points])))
        return max(scores, default=0), boxes


def alternate_scores(source, detector, on_frame=None):
    previous, previous_boxes = None, []
    scores, people = [], []
    for frame in decode_frames(source):
        score, source_boxes = detector.detect(frame)
        normalized, (scale, x, y) = letterbox(frame, CANONICAL, centered=True)
        gray = cv2.cvtColor(normalized, cv2.COLOR_BGR2GRAY)
        boxes = []
        for box in source_boxes:
            left, top, right, bottom = np.rint(np.clip(
                np.asarray(box) * scale + [x, y, x, y], 0, CANONICAL)).astype(int)
            if right - left >= 3 and bottom - top >= 8:
                boxes.append((left, top, right, bottom))
        movement = motion_score(previous, gray, previous_boxes, boxes) if previous is not None else 0
        scores.append((score, movement, score * (0.25 + min(movement / 30, 1))))
        if on_frame:
            on_frame(frame, len(scores) - 1)
        people.append(len(boxes))
        previous, previous_boxes = gray, boxes
    return scores, people


def budget_windows(scores, duration, limit=6):
    """Take the top eligible non-overlapping windows without the relative-score cutoff."""
    width = min(12, len(scores))
    ranked = []
    for index in range(len(scores) - width + 1) if width else ():
        section = scores[index:index + width]
        if max(row[0] for row in section) < 0.35 or np.mean([row[1] for row in section]) < 1:
            continue
        start, end = index / 2, min(duration, (index + width) / 2)
        if end > start:
            ranked.append((float(np.mean([row[2] for row in section])), start, end))
    selected = []
    for _, start, end in sorted(ranked, reverse=True):
        if all(end <= item['start'] or start >= item['end'] for item in selected):
            selected.append(dict(start=start, end=end))
            if len(selected) == limit:
                break
    return selected


def pose_proposals(detector, frame, time):
    """Rank high reaches and horizontal dives. Neither cue establishes possession."""
    height, width = frame.shape[:2]
    for pose in detector.poses:
        points = {i: (p.x * width, p.y * height) for i, p in enumerate(pose)
                  if p.visibility >= 0.35 and 0 <= p.x <= 1 and 0 <= p.y <= 1}
        shoulders = [points[i] for i in (11, 12) if i in points]
        hips = [points[i] for i in (23, 24) if i in points]
        hands = [points[i] for i in (15, 16) if i in points]
        if not shoulders or not hips or not hands or len(points) < 8:
            continue
        sx, sy = np.mean(shoulders, axis=0)
        hx, hy = np.mean(hips, axis=0)
        torso = math.hypot(sx - hx, sy - hy)
        if torso < 8:
            continue
        reach = (sy - min(y for x, y in hands)) / torso
        horizontal = abs(sx - hx) / torso
        xs, ys = zip(*points.values())
        aspect = (max(xs) - min(xs)) / max(1, max(ys) - min(ys))
        if horizontal > 0.65 and aspect > 0.85:
            kind, strength = 'layout', horizontal * min(aspect, 2)
        elif reach > 0.12 and sy < hy:
            kind, strength = 'sky', reach
        else:
            continue
        box = (min(xs)/width, min(ys)/height, max(xs)/width, max(ys)/height)
        yield dict(kind=kind, impact=round(time, 3), box=box, score=float(strength))


def find_candidates(source, duration):
    if duration < 1:
        return []
    proposals = []
    detector = PoseDetector(POSE_MODEL)

    def collect(frame, index):
        proposals.extend(pose_proposals(detector, frame, index / 2 + 0.25))

    try:
        pose_scores, _ = alternate_scores(source, detector, collect)
    finally:
        detector.model.close()
    limit = max(6, math.ceil(duration / 12))
    windows = []
    for name, scores in [('mediapipe', pose_scores), ('nanodet', frame_scores(source))]:
        for window in budget_windows(scores, duration, limit):
            windows.append(dict(**window, models=[name]))
    # Keep isolated posture cues even when the motion ranking missed them.
    for cue in sorted(proposals, key=lambda item: -item['score']):
        t = cue['impact']
        if not any(w['start'] + .5 <= t <= w['end'] - .5 for w in windows):
            start = max(0, min(t - 3, duration - 6))
            windows.append(dict(start=start, end=min(start + 6, duration), models=['mediapipe']))
    candidates = []
    for window in sorted(windows, key=lambda w: w['start']):
        if candidates and window['start'] <= candidates[-1]['start'] + 1:
            previous = candidates[-1]
            previous['end'] = max(previous['end'], window['end'])
            previous['models'] = sorted(set(previous['models'] + window['models']))
        else:
            candidates.append(window)
    for window in candidates:
        best = max((cue for cue in proposals if window['start'] <= cue['impact'] < window['end']),
                   key=lambda cue: cue['score'], default=None)
        window['kind'] = best['kind'] if best else None
    return sorted(candidates, key=lambda item: item['kind'] is None)


def local_focus(detector, source, start, end, kind):
    cues = []
    fps = 8
    for index, frame in enumerate(decode_frames(source, start, end - start, fps)):
        detector.detect(frame)
        time = start + (index + .5) / fps
        cues.extend(cue for cue in pose_proposals(detector, frame, time)
                    if cue['kind'] == kind and time < end)
    return max(cues, key=lambda cue: cue['score'], default=None)


def framing(proposal, duration):
    if not proposal or not .5 <= proposal['impact'] <= duration - .5:
        return None
    left, top, right, bottom = proposal['box']
    extent = max(right - left, bottom - top)
    if extent <= 0:
        return None
    return dict(kind=proposal['kind'], impact=proposal['impact'],
                x=round((left + right) / 2, 4),
                y=round(top + (.38 if proposal['kind'] == 'sky' else .5) * (bottom - top), 4),
                zoom=round(min(3, max(1.25, .5 / extent)), 2))
