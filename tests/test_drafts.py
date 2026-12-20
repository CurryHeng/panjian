from fastapi.testclient import TestClient
from time import monotonic, sleep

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


def test_batch_agent_uses_selected_sources_and_preserves_unlocated_manual_pick(tmp_path, monkeypatch):
    from app import catch_agent

    files = []
    monkeypatch.setattr('app.main.probe', lambda _: dict(duration=10, width=320, height=180))
    monkeypatch.setattr(catch_agent, 'configured_model', lambda _: object())

    def scan(config, source, duration, kinds, update, cancelled):
        assert kinds == ('sky',)
        files.append(source.name)
        update(1, 1, [dict(kind='sky', start_ms=1000, end_ms=5000, contact_ms=3000)], [])

    def focus(config, source, start, end, hint, kind):
        assert source.name in files
        if (start, end) == (5000, 7000):
            assert hint is None
            return dict(status='pending', reason='没有连续控盘证据')
        assert (start, end, hint) == (2100, 4100, 3000)
        track = [dict(time=t, x=x, y=.5) for t, x in [(2.7, .2), (3, .3), (3.4, .4)]]
        effect = dict(kind='sky', impact=3, x=.3, y=.5, zoom=2, track=track,
                      slow_before=.19, slow_after=.25, slow_rate=.35)
        return dict(status='confirmed', start=2.3, end=4, effect=effect, evidence='落地控盘')

    monkeypatch.setattr(catch_agent, 'scan_source', scan)
    monkeypatch.setattr(catch_agent, 'plan_edit', focus)
    with TestClient(create_app(tmp_path)) as client:
        pid = client.post('/api/batches').json()['id']
        url = f'/api/projects/{pid}'
        for name in ('a.mp4', 'b.mp4', 'c.mp4'):
            project = client.post(url+'/sources', files={'file': (name, b'video')}).json()
        a, b, c = [item['source_id'] for item in project['sources']]
        search = url+'/catch-agent/search'
        assert client.post(search, json=dict(asset_ids=[c, a], kind='sky')).status_code == 202
        deadline = monotonic() + 4
        while (data := client.get(search).json())['status'] == 'running' and monotonic() < deadline:
            sleep(.01)
        assert data['status'] == 'completed'
        assert [item['asset_id'] for item in data['candidates']] == [c, a]
        assert files == [c+'.mp4', a+'.mp4']
        automatic = dict(id='ai', asset_id=c, origin='ai', action='sky',
                         source_in_ms=2100, source_out_ms=4100, hint_ms=3000)
        manual = dict(id='manual', asset_id=a, origin='manual', action='unknown',
                      source_in_ms=5000, source_out_ms=7000)
        rejected = dict(manual, id='rejected', origin='ai', action='sky')
        request = dict(project_id=pid, schema_version=1, base_revision=project['revision'],
                       candidates=[automatic, rejected, manual], provider='qwen')
        draft = client.post(url+'/drafts', json=request)
        assert draft.is_success, draft.text
        timeline = draft.json()['timeline']
        featured, unresolved, ordinary = timeline['tracks'][0]['clips']
        assert (featured['source_in_ms'], featured['source_out_ms']) == (2100, 4100)
        assert featured['focus_highlight']['track'][1]['time_ms'] == 3000
        assert featured['speed_segments'][2]['rate'] == .35
        assert timeline['transitions'][0]['effect'] == 'fade'
        assert (ordinary['source_in_ms'], ordinary['source_out_ms']) == (5000, 7000)
        rejected_result = draft.json()['results'][1]
        assert rejected_result == dict(candidate_id='rejected', clip_id=unresolved['id'], status='needs_location',
                                       reason='没有连续控盘证据')
        assert (unresolved['source_in_ms'], unresolved['source_out_ms']) == (5000, 7000)
        assert 'focus_highlight' not in unresolved and 'speed_segments' not in unresolved
        assert draft.json()['results'][2]['status'] == 'needs_location'
        empty = client.post(url+'/drafts', json={**request, 'candidates': [rejected]})
        assert empty.is_success
        assert len(empty.json()['timeline']['tracks'][0]['clips']) == 1
        twenty = [dict(automatic, id=f'ai-{i}') if i % 2 == 0 else dict(rejected, id=f'ai-{i}')
                  for i in range(20)]
        response = client.post(url+'/drafts', json={**request, 'candidates': twenty})
        assert response.is_success, response.text
        payload = response.json()
        assert [row['candidate_id'] for row in payload['results']] == [item['id'] for item in twenty]
        assert len(payload['timeline']['tracks'][0]['clips']) == 20
        assert client.get(url).json()['clips'] == []
