"""From the ZHUYING root: score the same source-time events before and after a change."""
import argparse
import json
import math
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def score(cases, data):
    stats = {}
    for case in cases:
        source, duration = case['source'], case['duration']
        rows = data[source]
        last = covered = 0
        for row in sorted(rows, key=lambda r: r['start']):
            a, b = row['start'], row['end']
            if not 0 <= a < b <= duration + .001:
                raise ValueError(f'{source} 时间越界 {a}–{b}')
            covered += max(0, b - max(a, last))
            last = max(b, last)
        print(f'{source}  {len(rows)} 段  时间覆盖 {covered/duration:.1%}')
        for kind, ms in case['events']:
            matches = [r for r in rows if r['start'] <= ms / 1000 < r['end']]
            flags = (bool(matches), any(r.get('kind') == kind for r in matches),
                     any(len(set(r['models'])) > 1 for r in matches))
            stats[(source, kind, ms)] = flags
            print(' ', kind, ms, '覆盖 / 类型 / 共荐', *map(int, flags))
    print('候选总数', sum(len(data[c['source']]) for c in cases))
    for kind in ('sky', 'layout'):
        group = [flags for key, flags in stats.items() if key[1] == kind]
        counts = [sum(column) for column in zip(*group)]
        print(kind, len(group), '个标注，覆盖 / 类型 / 共荐', counts if group else '未标注')
    return stats


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--read', type=Path)
    mode.add_argument('--run', type=Path)
    parser.add_argument('--videos', type=Path, default=ROOT / '素材' / '视频')
    parser.add_argument('--baseline', type=Path)
    args = parser.parse_args()
    cases = read(HERE / 'cases.json')
    required = {c['source'] for c in cases}
    baseline = read(args.baseline) if args.baseline else None
    if args.run:
        if args.run.exists():
            parser.error('请为结果指定新文件')
        missing = [name for name in sorted(required) if not (args.videos/name).is_file()]
        if missing:
            parser.error('缺少原片 ' + ', '.join(missing))
        sys.path.insert(0, str(ROOT))
        from app.catch_search import find_candidates
        from app.media import probe
        data = {}
        for case in cases:
            source = args.videos / case['source']
            duration = probe(source)['duration']
            if source.stat().st_size != case['bytes'] or not math.isclose(
                    duration, case['duration'], abs_tol=.01):
                parser.error(f'素材版本不同 {source}')
            data[source.name] = find_candidates(source, duration)
            print('已分析', source.name, flush=True)
        args.run.parent.mkdir(parents=True, exist_ok=True)
        with args.run.open('x', encoding='utf-8') as stream:
            json.dump(data, stream, ensure_ascii=False, indent=2)
    else:
        data = read(args.read)
    for batch in [data] + ([baseline] if baseline is not None else []):
        if required - batch.keys():
            parser.error('缺少窗口记录 ' + ', '.join(sorted(required - batch.keys())))
    print('本次')
    current = score(cases, data)
    if baseline is not None:
        print('基线')
        before = score(cases, baseline)
        for key, flags in current.items():
            if flags != before[key]:
                print('变化', key, before[key], '->', flags)


if __name__ == '__main__':
    main()
