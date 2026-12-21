from fastapi.testclient import TestClient

from app.main import create_app


def test_landing_and_editor_are_separate(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        home = client.get('/')
        assert home.status_code == 200
        assert '<title>逐影 · 运动集锦 AI 剪辑</title>' in home.text
        assert 'href="/workspace"' in home.text and '进入工作台' in home.text
        assert 'id="file"' not in home.text and '/static/app.js' not in home.text
        editor = client.get('/workspace')
        assert editor.status_code == 200
        assert '<title>剪辑工作台 · 逐影</title>' in editor.text
        assert '<title>逐影 · 素材审核</title>' in client.get('/static/review.html').text
        assert client.get('/openapi.json').json()['info']['title'] == '逐影 · 本地剪辑工作台'
        assert 'href="/"' in editor.text and '返回首页' in editor.text
        assert 'class="hero"' not in editor.text
        for control in ('file', 'projects', 'video', 'timeline', 'export'):
            assert editor.text.count(f'id="{control}"') == 1
        assert editor.text.count('/static/app.js') == 1


def test_workbench_loader_is_hidden_and_served(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        editor = client.get('/workspace').text
        assert editor.count('id="layout-loader"') == 1
        assert 'id="layout-loader" hidden aria-hidden="true"' in editor
        assert 'id="layout-animation" muted loop playsinline preload="none"' in editor
        assert 'id="job" aria-live="polite"' in editor
        for ext, mime, budget in [('mp4', 'video/mp4', 1500000),
                                  ('jpg', 'image/jpeg', 500000)]:
            url = '/static/media/loader-cartoon.' + ext
            assert f'data-src="{url}"' in editor
            asset = client.get(url)
            assert asset.status_code == 200
            assert asset.headers['content-type'].startswith(mime)
            assert 0 < len(asset.content) <= budget
