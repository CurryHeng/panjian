import time

import imageio_ffmpeg
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.media import run_ffmpeg


def test_sources(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        pid = 'a' * 32
        directory = tmp_path / 'projects' / pid
        directory.mkdir()
        (directory / 'project.json').write_text(
            '{"duration":10,"sources":[{"source_id":"a","duration":2},{"source_id":"b","duration":10}]}')
        def save(**fields):
            return client.put(f'/api/projects/{pid}/clips', json={'clips':[dict(id='x', start=0, **fields)]})
        assert save(end=1).status_code == 422
        assert save(source_id='foreign', end=1).status_code == 422
        assert save(source_id='a', end=3).status_code == 422
        assert save(source_id='b', end=10).json()['clips'][0]['source_id'] == 'b'


def video(tmp_path, portrait=False):
    path = tmp_path / ('blue.mp4' if portrait else 'red.mp4')
    spec = 'blue:s=120x160:r=24' if portrait else 'red:s=160x120:r=15'
    sound = ['-f', 'lavfi', '-i', 'sine=duration=3', '-c:a', 'aac'] if portrait else []
    run_ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c='+spec+':d=3', *sound, '-c:v', 'libx264', path])
    return path.read_bytes()


def batch(client):
    response = client.post('/api/batches')
    assert response.status_code == 200
    return '/api/projects/' + response.json()['id']


def add(client, url, content):
    return client.post(url+'/sources', files={'file':('比赛.mp4',content,'video/mp4')})


def test_upload(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        url = batch(client)
        assert add(client,url,b'bad').status_code == 422
        add(client,url,video(tmp_path))
        blue = video(tmp_path,True)
        a,b = add(client,url,blue).json()['sources']
        assert a['source_id'] != b['source_id']
        assert client.delete(url+'/sources/'+a['source_id']).status_code == 200
        assert client.get(url+'/source',params={'source_id':b['source_id']}).content == blue
        assert client.get(url+'/source',params={'source_id':a['source_id']}).status_code == 404
        assert len(client.get(url).json()['sources']) == 1


def test_remove_only_the_requested_source_and_its_clips(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        url = batch(client)
        content = video(tmp_path)
        add(client, url, content)
        a, b = add(client, url, content).json()['sources']
        clips = [dict(id=str(i), source_id=s['source_id'], start=0, end=1)
                 for i, s in enumerate([a, b, a])]
        saved = client.put(url+'/clips', json=dict(clips=clips)).json()
        remove = url+'/sources/'+b['source_id']
        assert client.delete(remove, params={'base_revision': 0}).status_code == 409
        result = client.delete(remove, params={'base_revision': saved['revision']}).json()
        assert result['sources'] == [a]
        assert [c['id'] for c in result['clips']] == ['0', '2']


def test_remove_legacy_single_source(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        project = client.post('/api/projects', files={'file': ('one.mp4', video(tmp_path))}).json()
        url = '/api/projects/'+project['id']
        result = client.delete(url+'/sources/'+project['id']).json()
        assert result['sources'] == [] and result['clips'] == []
        assert add(client, url, video(tmp_path)).status_code == 200


def test_select():
    from app.multisource import select_batch
    sources = [{'source_id':k} for k in 'abc']
    plans = {k:dict(clips=[dict(id=k,start=0,end=t)], candidates=[dict(start=0,end=5,score=s)])
             for k,t,s in zip('abc',[25,40,20],[.8,.7,.9])}
    def ids(target):
        return [c['source_id'] for c in select_batch(sources, plans, target)['clips']]
    assert ids(60) == ['a','c']
    assert ids(45) == ['a','c']
    assert ids(10) == ['c']
    plans['c']['candidates'][0]['score'] = .8
    assert ids(25) == ['a']
    for p in plans.values():
        p['candidates'] = []
    assert ids(60) == []
    plans['a'] = dict(clips=[dict(id=str(i),start=i,end=i+1) for i in range(101)],
                      candidates=[dict(start=i,end=i+1,score=1) for i in range(101)])
    assert len(ids(200)) == 100


def test_ui():
    from pathlib import Path
    html = Path('app/static/index.html').read_text(encoding='utf8')
    assert 'id="file" multiple' in html
    assert 'id="sources"' in html


def wait(client, job):
    for _ in range(300):
        result = client.get('/api/jobs/'+job['id']).json()
        if result['status'] not in ('queued','running'):
            return result
        time.sleep(.1)
    pytest.fail('job timed out')


def test_export_settings(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        url = batch(client)
        path = tmp_path / 'portrait.mp4'
        run_ffmpeg(['-f', 'lavfi', '-i', 'color=s=810x1440:d=1', '-c:v', 'libx264', path])
        source = add(client, url, path.read_bytes()).json()['sources'][0]
        clip = dict(id='a', source_id=source['source_id'], start=0, end=1)
        assert client.put(url+'/clips', json=dict(clips=[clip])).is_success
        assert client.post(url+'/exports?quality=invalid').status_code == 422
        assert client.post(url+'/exports?resolution=0').status_code == 422
        result = wait(client, client.post(url+'/exports?resolution=720&quality=high').json())
        assert result['status'] == 'completed', result
        assert result['options'] == dict(resolution='720', quality='high')
        assert 'content-disposition' not in client.get(result['download_url']+'?inline=true').headers
        frames = imageio_ffmpeg.read_frames(str(tmp_path/'exports'/result['id']/'highlight.mp4'))
        try:
            assert next(frames)['size'] == (720, 1280)
        finally:
            frames.close()


def test_export(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        url = batch(client)
        add(client,url,video(tmp_path))
        sources = add(client,url,video(tmp_path,True)).json()['sources']
        clips = [dict(id=str(i),source_id=s['source_id'],start=0,end=2) for i,s in enumerate(sources)]
        edges = [dict(left='0',right='1',override='fade')]
        assert client.put(url+'/clips',json=dict(clips=clips,transitions=edges)).is_success
        result = wait(client,client.post(url+'/exports').json())
        assert result['status'] == 'completed', result
        path = tmp_path / 'exports' / result['id'] / 'highlight.mp4'
        frames = imageio_ffmpeg.read_frames(str(path))
        try:
            meta = next(frames)
            assert meta['size'] == (160,120) and meta['audio_codec']
            assert meta['duration'] == pytest.approx(3.7,abs=.15)
            pixels = list(frames)
            center = (60*160+80)*3
            assert pixels[0][center] > 200 and pixels[-1][center+2] > 200
        finally:
            frames.close()


def test_analysis(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        url = batch(client)
        a = add(client,url,video(tmp_path)).json()['sources'][0]
        job = client.post(url+'/analyze').json()
        assert wait(client,job)['status'] == 'no_candidates'
        clip = dict(id='x',start=0,end=1,source_id=a['source_id'])
        client.put(url+'/clips',json={'clips':[clip]})
        add(client,url,video(tmp_path,True))
        result = wait(client,client.post(url+'/analyze?append=true').json())
        assert result['status'] == 'analyzed'
        assert client.get(url).json()['clips'][0]['id'] == 'x'


def test_shared_budget_prefers_new_sources_before_repeats():
    from app.multisource import select_batch
    sources = [dict(source_id=k) for k in 'abc']
    plans = {}
    for sid, windows in {'a': [(0, 10, .47)], 'b': [(0, 13, .61), (44, 92, .59)],
                         'c': [(24, 45, .55)]}.items():
        plans[sid] = dict(clips=[dict(id=sid+str(a), start=a, end=b) for a,b,_ in windows],
                          candidates=[dict(start=a, end=b, score=v) for a,b,v in windows])
    result = select_batch(sources, plans, 90)
    assert [c['source_id'] for c in result['clips']] == ['a', 'b', 'c']
    assert result['estimated_duration'] == 44


def test_turns_share_budget_without_id_collisions_or_split_fast_breaks():
    from app.multisource import select_batch
    from app.turns import split_turns, plan_from_turns

    turns = split_turns([dict(time=t, kind='ground', source='detected') for t in (20, 38)], 40)
    plan = plan_from_turns(turns, 40, [(1, 5, 1)] * 80, speed_ramp=False)
    assert len(plan['clips']) == 2
    plan['transition_motion'] = [5] * 80
    sources = [dict(source_id=s) for s in 'ab']
    plans = dict(a=plan, b=plan)
    for target, count in [(5, 2), (25, 2), (40, 4)]:
        clips = select_batch(sources, plans, target)['clips']
        assert len(clips) == len({c['id'] for c in clips}) == count
        assert [c['source_id'] for c in clips] == list('aabb')[:count]


def test_mixed_render_with_ramp_catch_and_transition(tmp_path):
    import json
    from app.media import output_timeline

    with TestClient(create_app(tmp_path)) as client:
        url = batch(client)
        add(client, url, video(tmp_path))
        a, b = add(client, url, video(tmp_path, True)).json()['sources']
        clips = [
            dict(id='a', source_id=a['source_id'], start=0, end=2, source='proxy', turn_ids=['t1'],
                 speed_plan=[dict(start=0, end=1, speed=0.5, source='proxy'),
                             dict(start=1, end=2, speed=2, source='proxy')]),
            dict(id='b', source_id=b['source_id'], start=0, end=2,
                 catch_highlight=dict(kind='layout', impact=1, x=0.5, y=0.5, zoom=2))]
        clips[0]['speed_plan'][0]['end'] = 0.9
        assert client.put(url+'/clips', json=dict(clips=clips)).status_code == 422
        clips[0]['speed_plan'][0]['end'] = 1
        edges = [dict(left='a', right='b', override='fade')]
        saved = client.put(url+'/clips', json=dict(clips=clips, transitions=edges)).json()
        assert saved['clips'][0]['turn_ids'] == ['t1']
        assert saved['clips'][1]['catch_highlight']['kind'] == 'layout'
        job = wait(client, client.post(url+'/exports').json())
        assert job['status'] == 'completed', job
        report = json.loads((tmp_path/'exports'/job['id']/'render-plan.json').read_text(encoding='utf8'))
        timeline = report['output_timeline']
        assert timeline == output_timeline(saved['clips'], saved['transitions'])
        assert [c['source_id'] for c in timeline] == [a['source_id'], b['source_id']]
        assert [len(c['speed_plan']) for c in timeline] == [2, 5]
        assert timeline[1]['output_start'] == pytest.approx(2.2)
        assert report['output_duration'] == pytest.approx(timeline[-1]['output_end'], abs=0.15)
