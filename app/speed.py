"""Validated piecewise timing shared by export, persistence and quality checks."""
import math


def catch_sections(clip, speed):
    highlight = clip['catch_highlight']
    impact = highlight['impact']
    start, end = clip['start'], clip['end']
    if not start + 0.5 <= impact <= end - 0.5:
        raise ValueError('触盘前后各需保留至少 0.5 秒')
    if highlight.get('slow_rate') is not None:
        before, after = highlight['slow_before'], highlight['slow_after']
        cuts = (start, impact - before - .16, impact - before, impact + after, impact + after + .10, end)
        rates = (1, .65, highlight['slow_rate'], .65, 1) if highlight['slow_rate'] < 1 else (1,) * 5
    else:
        cuts = (start, impact - 0.38, impact - 0.14, impact + 0.18, impact + 0.42, end)
        rates = (1, .65, .3, .65, 1)
    return [dict(start=a, end=b, speed=rate * speed)
            for a, b, rate in zip(cuts, cuts[1:], rates)]


def speed_sections(clip):
    start,end,base = clip['start'],clip['end'],clip.get('speed',1)
    if not all(math.isfinite(v) for v in (start,end,base)) or start<0 or end<=start or not 0.5<=base<=2:
        raise ValueError('片段起止或速度无效')
    plan=clip.get('speed_plan') or []
    focus = clip.get('focus_highlight')
    if focus and (clip.get('catch_highlight') or not start <= focus['impact'] < end):
        raise ValueError('推进位置不在片段内或重复设置了推进')
    if clip.get('catch_highlight'):
        if plan:
            raise ValueError('接盘高光自带分段变速')
        return catch_sections(clip, base)
    if not plan:return [dict(start=start,end=end,speed=base)]
    if len(plan)>64:raise ValueError('单片段最多64个变速子区间')
    cursor=start;sections=[]
    for item in plan:
        a,b,s=item['start'],item['end'],item['speed']
        if (not all(math.isfinite(v) for v in (a,b,s)) or abs(a-cursor)>1e-5 or b<=a
                or b>end+1e-5 or not 0.3<=s<=2 or item.get('source') not in ('detected','proxy','assumed','manual')):
            raise ValueError('变速计划须连续覆盖片段、范围有效且含来源')
        sections.append(dict(start=a,end=b,speed=s*base,source=item['source'],reason=item.get('reason','')))
        cursor=b
    if abs(cursor-end)>1e-5:raise ValueError('变速计划未覆盖片段末尾')
    return sections


def clip_duration(clip):
    return sum((s['end']-s['start'])/s['speed'] for s in speed_sections(clip))


def atempo_chain(speed):
    parts=[]
    while speed<0.5:parts.append('atempo=0.5');speed/=0.5
    while speed>2:parts.append('atempo=2');speed/=2
    parts.append(f'atempo={speed}')
    return ','.join(parts)
