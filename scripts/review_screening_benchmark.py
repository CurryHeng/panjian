"""Review the union of local benchmark windows and retain independent event labels."""
import argparse
import csv
import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from app.visual_review import QwenReviewer, ReviewError
from scripts.compare_screening_models import MODEL_FILES


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def review_windows(directory, source_dir, *, local_only=False):
    inventory = {item['name']: item for item in read_json(directory / 'inventory.json')}
    windows = {}
    for model in MODEL_FILES:
        file = directory / f'{model}.json'
        if not file.exists():
            continue
        for item in read_json(file)['sources']:
            for window in item['fixed_budget_candidates']:
                key = item['source'], round(window['start'] * 1000), round(window['end'] * 1000)
                windows.setdefault(key, []).append(model)

    reviewer = None if local_only else QwenReviewer.from_environment()
    cache_file = directory / 'qwen-responses.jsonl'
    cache = {}
    if cache_file.exists():
        for line in cache_file.read_text(encoding='utf-8').splitlines():
            row = json.loads(line)
            cache[row['cache_key']] = row
    keys = {}
    identity = reviewer_identity(reviewer) if reviewer else None
    for window in windows:
        source, start, end = window
        stamp = (source_dir / source).stat()
        key = (source, stamp.st_size, stamp.st_mtime_ns, start, end)
        if identity:
            keys[window] = json.dumps((*identity, *key), ensure_ascii=False)
        else:
            suffix = list(key)
            keys[window] = next((cached for cached in reversed(cache) if json.loads(cached)[-5:] == suffix), '')

    def review(window):
        source, start, end = window
        size = inventory[source]['width'], inventory[source]['height']
        started = time.perf_counter()
        for index in range(3):
            try:
                response = reviewer.review(source_dir / source, start, end, source_size=size)
                return dict(cache_key=keys[window], result=response, seconds=round(time.perf_counter() - started, 2))
            except ReviewError as exc:
                message = str(exc)
                if index < 2 and ('HTTP 429' in message or 'HTTP 5' in message or '超时' in message):
                    time.sleep(2 ** (index + 1))
                    continue
                return dict(cache_key=keys[window], error=message, seconds=round(time.perf_counter() - started, 2))

    if reviewer:
        pending = [window for window in windows if keys[window] not in cache]
        print(f'Qwen: {len(pending)} new requests for {len(windows)} distinct windows', flush=True)
        with cache_file.open('a', encoding='utf-8') as log, ThreadPoolExecutor(max_workers=3) as pool:
            for count, row in enumerate(pool.map(review, pending), 1):
                cache[row['cache_key']] = row
                log.write(json.dumps(row, ensure_ascii=False) + '\n')
                log.flush()
                if count % 12 == 0 or count == len(pending):
                    print(f'Qwen: {count}/{len(pending)}', flush=True)

    with (directory / 'window-comparison.csv').open('w', encoding='utf-8-sig', newline='') as file:
        writer = csv.writer(file)
        writer.writerow(['source', 'start_ms', 'end_ms', 'initial_models', 'qwen_action',
                         'qwen_possession', 'qwen_contact_ms', 'qwen_error', 'qwen_reason'])
        for (source, start, end), models in windows.items():
            record = cache.get(keys[source, start, end], {})
            result = record.get('result', {})
            writer.writerow([source, start, end, '|'.join(models), result.get('action_type'),
                             result.get('possession'), result.get('contact_ms'), record.get('error'),
                             result.get('reason')])


def reviewer_identity(reviewer):
    from app import visual_review

    prompt_hash = hashlib.sha256(visual_review.PROMPT.encode()).hexdigest()[:12]
    return reviewer.endpoint, reviewer.model, visual_review.FRAME_STEP_MS, prompt_hash


def score_labeled_events(directory, label_path):
    labels = read_json(label_path)
    with (directory / 'window-comparison.csv').open(encoding='utf-8-sig', newline='') as file:
        windows = list(csv.DictReader(file))
    summary, detail = [], []
    for model in MODEL_FILES:
        result = read_json(directory / f'{model}.json')
        candidates = [window for window in windows if model in window['initial_models'].split('|')]
        initial_hits, qwen_hits, new_initial_hits, new_qwen_hits = 0, 0, 0, 0
        for event in labels:
            time_ms = event['contact_ms']
            matches = [w for w in candidates if w['source'] == event['source']
                       and int(w['start_ms']) <= time_ms < int(w['end_ms'])]
            verified = any(w['qwen_action'] == 'sky' and w['qwen_possession'] == 'caught'
                           and w['qwen_contact_ms'] and abs(int(w['qwen_contact_ms']) - time_ms) <= 750
                           for w in matches)
            initial_hits += bool(matches)
            qwen_hits += verified
            if event['new_source']:
                new_initial_hits += bool(matches)
                new_qwen_hits += verified
            window = matches[0] if matches else {}
            detail.append(dict(model=model, source=event['source'], reference_ms=time_ms, covered=bool(matches),
                               start_ms=window.get('start_ms'), end_ms=window.get('end_ms'),
                               api_action=window.get('qwen_action'), api_possession=window.get('qwen_possession'),
                               api_contact_ms=window.get('qwen_contact_ms'), api_error=window.get('qwen_error'),
                               survived_qwen=verified))
        summary.append(dict(model=model, files=len(result['sources']), candidates=len(candidates),
                            reference_events=len(labels), initial_hits=initial_hits, qwen_hits=qwen_hits,
                            new_reference_events=sum(event['new_source'] for event in labels),
                            new_initial_hits=new_initial_hits, new_qwen_hits=new_qwen_hits,
                            qwen_sky_predictions=sum(w['qwen_action'] == 'sky' and w['qwen_possession'] == 'caught'
                                                     for w in candidates),
                            qwen_errors=sum(bool(w['qwen_error']) for w in candidates),
                            cpu_seconds=round(sum(s['elapsed_seconds'] for s in result['sources']), 2)))
    for name, rows in (('summary.csv', summary), ('labeled-event-comparison.csv', detail)):
        with (directory / name).open('w', encoding='utf-8-sig', newline='') as file:
            writer = csv.DictWriter(file, fieldnames=rows[0].keys())
            writer.writeheader()
            writer.writerows(rows)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('source_dir', type=Path)
    parser.add_argument('--local-only', action='store_true', help='Build the CSV from existing results, without API calls')
    parser.add_argument('--labels', type=Path, help='Score manually verified Sky times after all four runs')
    args = parser.parse_args()
    review_windows(args.directory, args.source_dir, local_only=args.local_only)
    if args.labels:
        score_labeled_events(args.directory, args.labels)
