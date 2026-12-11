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
