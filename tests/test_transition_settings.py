"""Exercise the same save endpoint used by a browser editing an existing project."""
import json

from fastapi.testclient import TestClient

from app.main import create_app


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
        assert save(clips, transitions=[])[0]['effect'] == 'slideleft'
        assert all(row['override'] is None for row in save(clips[::-1], transitions=choices))
        bad = [dict(left='a', right='b', override='unknown')]
        assert client.put(url, json=dict(clips=clips, transitions=bad)).status_code == 422
