"""Exercise the same save endpoint used by a browser editing an existing project."""
import json

from fastapi.testclient import TestClient
import pytest

from app.main import create_app
from app.media import export_clips, output_timeline, run_ffmpeg
from app.quality import inspect_export
from app.transitions import plan_transitions


def test_transition_preferences_follow_adjacent_clip_ids(tmp_path):
    pid = 'a' * 32
    directory = tmp_path / 'projects' / pid
    directory.mkdir(parents=True)
    path = directory / 'project.json'
    path.write_text(json.dumps(dict(id=pid, duration=60, clips=[], transition_motion=[15] * 120)))
    clips = [dict(id=name, start=a, end=b) for name, a, b in [('a', 0, 3), ('b', 6, 8), ('c', 40, 44)]]
    with TestClient(create_app(tmp_path)) as client:
        url = f'/api/projects/{pid}/clips'

        def save(items, **settings):
            response = client.put(url, json=dict(clips=items, **settings))
            assert response.status_code == 200, response.text
            return response.json()['transitions']

        choices = [dict(left='a', right='b', override='wipeleft')]
        rows = save(clips, transitions=choices)
        assert [(r['recommended'], r['effect']) for r in rows] == [
            ('slideleft', 'wipeleft'), ('fadeblack', 'fadeblack')]
        assert client.get(f'/api/projects/{pid}').json()['transitions'] == rows
        clips[1]['start'] += 0.5
        assert save(clips)[0]['effect'] == 'wipeleft'
        longer = [dict(left='a', right='b', override='wipeleft', requested_duration=1.2)]
        row = save(clips, transitions=longer)[0]
        assert row['requested_duration'] == 1.2
        assert row['duration'] == pytest.approx(22 / 30)
        assert save(clips)[0] == row
        assert save(clips, transitions=[])[0]['effect'] == 'slideleft'
        assert all(row['override'] is None for row in save(clips[::-1], transitions=choices))
        bad = [dict(left='a', right='b', override='unknown')]
        assert client.put(url, json=dict(clips=clips, transitions=bad)).status_code == 422


def test_export_transitions_use_rendered_clip_boundaries(tmp_path):
    source = tmp_path / 'source.mp4'
    run_ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=30:d=4',
                '-f', 'lavfi', '-i', 'sine=d=4', '-c:v', 'libx264', source])
    clips = [
        dict(id='a', start=0, end=1.5, speed_plan=[
            dict(start=0, end=0.5, speed=0.5, source='proxy'),
            dict(start=0.5, end=1.5, speed=2, source='proxy'),
        ]),
        dict(id='b', start=2, end=3.5, speed=2, speed_plan=[
            dict(start=2, end=3.5, speed=2, source='proxy'),
        ]),
    ]
    transitions = plan_transitions(clips, None, [dict(left='a', right='b', override='fade')])
    assert transitions[0]['duration'] == pytest.approx(5 / 30)
    timeline = output_timeline(clips, transitions)
    assert timeline[1]['output_start'] == pytest.approx(1.5 - 5 / 30)
    output = export_clips(source, clips, tmp_path / 'export', transitions)
    report = inspect_export(output, clips, expect_audio=True, transitions=transitions)
    assert report['status'] == 'passed', report
    assert report['expected_duration'] == pytest.approx(timeline[-1]['output_end'])
