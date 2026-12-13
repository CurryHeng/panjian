from fastapi.testclient import TestClient

from app.main import create_app


def test_landing_and_editor_are_separate(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        home = client.get('/')
        assert home.status_code == 200
        assert 'href="/workspace"' in home.text and '进入工作台' in home.text
        assert 'id="file"' not in home.text and '/static/app.js' not in home.text
        editor = client.get('/workspace')
        assert editor.status_code == 200
        assert 'href="/"' in editor.text and '返回首页' in editor.text
        assert 'class="hero"' not in editor.text
        for control in ('file', 'projects', 'video', 'timeline', 'export'):
            assert editor.text.count(f'id="{control}"') == 1
        assert editor.text.count('/static/app.js') == 1
