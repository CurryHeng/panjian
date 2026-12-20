"""Recommend cuts from source spacing and measured picture movement."""
import math
from typing import Literal

from app.speed import clip_duration

Effect = Literal['cut', 'fade', 'slideleft', 'fadeblack', 'wipeleft']
MAX_TRANSITION_SECONDS = 2


def _recommend(left, right, motion):
    if isinstance(motion, dict):
        a, b = left['source_id'], right['source_id']
        if a == b:
            return _recommend(left, right, motion.get(a))
        samples = []
        for sid, index in ((a, math.ceil(left['end'] * 2) - 1), (b, math.floor(right['start'] * 2))):
            values = motion.get(sid, [])
            if 0 <= index < len(values):
                samples.append(values[index])
        if not samples:
            return 'cut', '跨素材切换，缺少运动采样'
        if sum(samples) / len(samples) >= 12:
            return 'slideleft', '跨素材切换，画面变化较快'
        return 'fade', '跨素材切换，画面变化较缓'
    gap = abs(right['start'] - left['end'])
    if motion is None or gap <= 1:
        return 'cut', '原片衔接紧密' if gap <= 1 else '缺少运动采样'
    if gap >= 20:
        return 'fadeblack', '原片时间相隔至少20秒'
    indices = (math.ceil(left['end'] * 2) - 1, math.floor(right['start'] * 2))
    values = [motion[i] for i in indices if 0 <= i < len(motion)]
    if not values:
        return 'cut', '缺少运动采样'
    if sum(values) / len(values) >= 12:
        return 'slideleft', '切点附近画面变化较快'
    return 'fade', '切点附近画面变化较缓'


def plan_transitions(clips, motion, overrides=()):
    choices = {(item['left'], item['right']): item for item in overrides}
    result = []
    for left, right in zip(clips, clips[1:]):
        recommended, reason = _recommend(left, right, motion)
        choice = choices.get((left['id'], right['id']), {})
        override = choice.get('override')
        requested = choice.get('requested_duration')
        effect = override or recommended
        lengths = [clip_duration(c) for c in (left, right)]
        frames = math.floor(30 * min(requested if requested is not None else .3, min(lengths) / 2) + 1e-8)
        if frames < 2:
            effect, reason = 'cut', '片段过短，直接切换'
        result.append(dict(left=left['id'], right=right['id'], recommended=recommended,
                           override=override, requested_duration=requested, effect=effect, reason=reason,
                           duration=0 if effect == 'cut' else frames / 30))
    return result
