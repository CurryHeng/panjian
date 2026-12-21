from copy import deepcopy
from pathlib import Path
import json

import pytest

from app import highlights, timeline
from scripts.local_highlight_demo import make_clip


def test_example_timing_follows_explicit_speed_and_transition():
    example = Path(__file__).resolve().parents[1] / 'docs' / 'timeline-integration-example.json'
    draft = json.loads(example.read_text(encoding='utf-8'))
    draft['timeline']['tracks'].pop()  # This renderer takes one video track.
    layout, end = timeline._layout(draft)
    assert [(length, overlap, gap) for _, _, length, overlap, gap in layout] == [
        (3300, 0, 0), (2347, 300, 0),
    ]
    assert end == 5347

    edited = deepcopy(draft)
    edited['timeline']['tracks'][0]['clips'][1]['timeline_start_ms'] = 5000
    with pytest.raises(ValueError, match='交叠'):
        timeline._layout(edited)
    edited['timeline']['transitions'].clear()
    layout, end = timeline._layout(edited)
    assert layout[1][-1] == 1700
    assert end == 7347


def test_generate_uses_candidates_from_both_assets(monkeypatch):
    monkeypatch.setattr(timeline.media, 'probe', lambda path: {'duration': 12})
    monkeypatch.setattr(highlights, 'frame_scores', lambda path: [(0.8, 20, 0.7)] * 24)

    draft = timeline.generate_draft('project', 3, {'a': 'a.mp4', 'b': 'b.mp4'}, limit=2)
    layout, end = timeline._layout(draft)
    assert draft['base_revision'] == 3
    assert [clip['asset_id'] for clip, *_ in layout] == ['a', 'b']
    assert all(clip['recommendation']['status'] == 'candidate' for clip, *_ in layout)
    assert layout[1][-2] == 300
    assert end == 11700


def test_local_candidate_writes_push_in_and_catch_speed_profile():
    clip = make_clip(dict(asset_id='a', candidate_id='demo', start_ms=6000, end_ms=12000,
                          anchor_ms=9000, evidence='player_motion_only',
                          focus=dict(x=0.7, y=0.6, zoom=3.2)))
    draft = timeline.arrange_draft('demo', 0, [dict(id='a', kind='video', duration_ms=12000)], [clip])
    [(saved, sections, _, _, _)], _ = timeline._layout(draft)
    assert saved['focus_highlight'] == dict(impact_ms=9000, x=0.7, y=0.6, zoom=3.2)
    assert saved['recommendation']['status'] == 'candidate'
    assert [part['speed'] for part in sections] == [1, 0.65, 0.3, 0.65, 1]
    assert (sections[2]['start'], sections[2]['end']) == (8.86, 9.18)
