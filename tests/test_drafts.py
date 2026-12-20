from fastapi.testclient import TestClient
from app.main import create_app


def test_draft_is_read_only_and_revision_bound(tmp_path, monkeypatch):
    monkeypatch.setattr('app.main.probe', lambda _: dict(duration=6, width=320, height=180))
    with TestClient(create_app(tmp_path)) as client:
        pid = client.post('/api/batches').json()['id']
        url = f'/api/projects/{pid}'
        for name in ('a.mp4', 'b.mp4'):
            project = client.post(url+'/sources', files={'file': (name, b'video')}).json()
        a, b = [s['source_id'] for s in project['sources']]
        rev = project['revision']
        monkeypatch.setattr('app.drafts.build_plan', lambda *_: {'clips': [dict(start=1, end=4)]})
        search = dict(asset_ids=[a], actions=['sky'])
        first = client.post(url+'/candidates', json=search).json()['candidates'][0]
        assert client.post(url+'/candidates', json=search).json()['candidates'][0] == first
        first.update(source_out_ms=3560, action='sky',
                     focus=dict(impact_ms=2000, x=0.4, y=0.5, zoom=2))
        other = dict(id='manual1', asset_id=b, source_in_ms=0, source_out_ms=2050,
                     origin='manual', action='unknown')
        req = dict(project_id=pid, schema_version=1, base_revision=rev, candidates=[first, other])
        draft = client.post(url+'/drafts', json=req).json()
        one, two = draft['timeline']['tracks'][0]['clips']
        assert one['source_out_ms'] == 3560 and one['catch_highlight']['impact_ms'] == 2000
        assert one['speed_segments'][1]['rate'] == 0.3
        assert two['timeline_start_ms'] == 3307 and two['asset_id'] == b
        assert client.get(url).json()['clips'] == []
        assert client.put(url+'/clips', json=dict(clips=[], base_revision=rev)).is_success
        assert client.post(url+'/drafts', json=req).status_code == 409
        assert client.put(url+'/clips', json=dict(clips=[], base_revision=rev)).status_code == 409
        req['base_revision'] += 1
        other['source_out_ms'] = 6001
        assert client.post(url+'/drafts', json=req).status_code == 422
        other.update(source_out_ms=5000, asset_id='not-in-project')
        assert client.post(url+'/drafts', json=req).status_code == 422


def test_motion_search_ignores_export_budget_and_does_not_invent_a_catch(tmp_path, monkeypatch):
    from app import drafts
    source = dict(id='a', name='input.mp4', source_name='input.mp4', duration=6)
    request = drafts.Search(asset_ids=['a'], actions=['layout'])
    plan = dict(clips=[], turns=[dict(start=0, end=6, motion_peak={'value': 0})])
    monkeypatch.setattr(drafts, 'build_plan', lambda *_: plan)
    assert not drafts.search(source, tmp_path, request)['candidates']
    plan['turns'][0]['motion_peak'].update(value=20, time=2.35)
    found, = drafts.search(source, tmp_path, request)['candidates']
    assert found['action'] == 'unknown'
    assert found['peak_ms'] == 2350
    plan['pose_hints'] = [dict(time=2, kind='sky'), dict(time=4, kind='layout')]
    hinted, = drafts.search(source, tmp_path, request)['candidates']
    assert hinted['action'] == 'unknown'
    assert hinted['action_hint'] == 'layout' and hinted['hint_ms'] == 4000
    data = drafts.DraftRequest(schema_version=1, project_id='a', base_revision=0, candidates=[found])
    result = drafts.generate(source, data)
    assert result['results'][0]['status'] == 'needs_location'
    assert 'catch_highlight' not in result['timeline']['tracks'][0]['clips'][0]


def test_applied_draft_effects_and_gain_round_trip(tmp_path, monkeypatch):
    monkeypatch.setattr('app.main.probe', lambda _: dict(duration=6, width=320, height=180))
    with TestClient(create_app(tmp_path)) as client:
        pid = client.post('/api/batches').json()['id']
        url = f'/api/projects/{pid}'
        source = client.post(url+'/sources', files={'file': ('a.mp4', b'video')}).json()['sources'][0]
        clip = dict(id='clip', source_id=source['source_id'], start=0, end=4, gain=0.4,
                    focus_highlight=dict(kind='sky', impact=1, x=0.3, y=0.7, zoom=2),
                    speed_plan=[dict(start=0, end=2, speed=0.3, source='detected'),
                                dict(start=2, end=4, speed=1, source='detected')])
        assert client.put(url+'/clips', json={'clips': [clip]}).is_success
        saved, = client.get(url).json()['clips']
        assert saved['gain'] == 0.4 and saved['focus_highlight'] == clip['focus_highlight']
        assert saved['speed_plan'][0]['speed'] == 0.3
        for bad in [dict(gain=-0.1), dict(gain=2),
                    dict(catch_highlight=clip['focus_highlight']),
                    dict(focus_highlight={**clip['focus_highlight'], 'impact': 4})]:
            assert client.put(url+'/clips', json={'clips': [{**clip, **bad}]}).status_code == 422
        assert client.get(url).json()['clips'] == [saved]


def test_local_pose_hints_need_neighboring_person_evidence():
    from app.highlights import action_hint
    stand = [(50, 40, 70, 100)]
    assert action_hint(stand, [(51, 26, 70, 85)], stand) == 'sky'
    assert action_hint(stand, [(30, 68, 90, 100)], []) == 'layout'
    assert action_hint(stand, stand, stand) is None
    assert action_hint([], [(30, 68, 90, 100)], []) is None
