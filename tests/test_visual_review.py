import io
import json

import pytest

from app import visual_review
from app.timeline import _layout, arrange_draft
from scripts.local_highlight_demo import make_api_clip


def test_qwen_result_builds_editable_sky_clip(monkeypatch):
    monkeypatch.setattr(visual_review, 'sampled_images', lambda *_: {0: (7000, 'AAA'), 1: (7250, 'BBB')})
    answer = dict(action_type='sky', possession='caught', contact_frame=1,
                  subject_box=[0.7, 0.4, 0.8, 0.6], reason='腾空后继续控盘')

    def respond(request, timeout):
        assert request.get_header('Authorization') == 'Bearer test-key'
        content = json.loads(request.data)['messages'][0]['content']
        assert '7250' in content[3]['text']
        assert content[4]['image_url']['url'].endswith('BBB')
        return io.BytesIO(json.dumps({'choices': [{'message': {'content': json.dumps(answer)}}]}).encode())

    monkeypatch.setattr(visual_review, 'urlopen', respond)
    result = visual_review.QwenReviewer('test-key', 'test-model').review(
        'video.mp4', 6000, 12000, source_size=(1920, 1080))
    window = dict(candidate_id='a_01', asset_id='a', start_ms=6000, end_ms=12000,
                  evidence='player_motion_only', observation_canvas=(1000, 1000),
                  observations=[dict(source_ms=ms, players=[(720, 410, 800, 610)])
                                for ms in range(7000, 7500, 100)])
    clip = make_api_clip(dict(window, api_review=result))
    effects = clip['catch_highlight']
    assert effects['kind'] == 'sky'
    assert effects['impact_ms'] == 7250
    assert effects['x'] == 0.76
    draft = arrange_draft('project', 0, [dict(id='a', kind='video', duration_ms=12000)], [clip])
    assert _layout(draft)[0][0][1][2]['speed'] == 0.3
    assert make_api_clip(dict(window, api_review=dict(result, possession='missed'))) is None
    assert make_api_clip(dict(window, api_review=dict(result, subject_box=None))) is None


@pytest.mark.parametrize(('box', 'neighbor_boxes', 'expected'), [
    ([0.32, 0.37, 0.38, 0.50], [(115, 76, 127, 95)], 'api_box_no_match'),
    ([0.60, 0.76, 0.66, 0.95], [(114, 76, 126, 95), (116, 76, 128, 95)], 'track_ambiguous'),
    ([0.60, 0.76, 0.66, 0.95], [], 'track_no_match'),
])
def test_unverified_subject_remains_pending(box, neighbor_boxes, expected):
    item = dict(start_ms=93500, end_ms=99500,
                api_review=dict(action_type='sky', possession='caught', contact_ms=99000, subject_box=box),
                observation_canvas=(192, 100),
                observations=[dict(source_ms=ms, players=[(115, 76, 127, 95)] if ms == 99000 else neighbor_boxes)
                              for ms in range(98800, 99300, 100)])
    assert make_api_clip(item) is None
    assert item['subject_validation']['status'] == expected


def test_review_rejects_invented_frame_id():
    answer = dict(action_type='layout', possession='caught', contact_frame=99,
                  subject_box=[0.1, 0.2, 0.3, 0.4], reason='evidence')
    with pytest.raises(visual_review.ReviewError):
        visual_review.parse_review(json.dumps(answer), {0: 6000})


def test_compatible_reviewer_uses_configured_endpoint_and_its_own_key(monkeypatch):
    endpoint = 'https://vision.example.test/v1/chat/completions'
    monkeypatch.setenv('DASHSCOPE_BASE_URL', '')
    monkeypatch.setenv('ZHUYING_REVIEW_API_URL', endpoint)
    monkeypatch.setenv('ZHUYING_REVIEW_API_KEY', 'compatible-key')
    monkeypatch.setenv('ZHUYING_REVIEW_MODEL', 'vision-test')
    monkeypatch.setenv('DASHSCOPE_API_KEY', 'qwen-key')
    monkeypatch.setattr(visual_review, 'sampled_images', lambda *_: {0: (7000, 'AAA')})

    def respond(request, timeout):
        assert request.full_url == endpoint
        assert request.get_header('Authorization') == 'Bearer compatible-key'
        assert json.loads(request.data)['model'] == 'vision-test'
        answer = dict(action_type='unknown', possession='unknown', contact_frame=None,
                      subject_box=None, reason='看不清')
        return io.BytesIO(json.dumps({'choices': [{'message': {'content': json.dumps(answer)}}]}).encode())

    monkeypatch.setattr(visual_review, 'urlopen', respond)
    reviewer = visual_review.ChatCompletionsReviewer.from_environment()
    assert reviewer.review('video.mp4', 7000, 8000, source_size=(1920, 1080))['possession'] == 'unknown'
    qwen = visual_review.QwenReviewer.from_environment()
    assert qwen.endpoint == visual_review.DASHSCOPE_URL and qwen.api_key == 'qwen-key'


def test_local_env_file_persists_key_and_environment_can_override(tmp_path, monkeypatch):
    local_env = tmp_path / '.env'
    local_env.write_text('# Local credentials\nDASHSCOPE_API_KEY="file-key"\n'
                         'PANJIAN_REVIEW_MODEL=qwen-test\n', encoding='utf-8-sig')
    monkeypatch.setattr(visual_review, 'LOCAL_ENV', local_env)
    monkeypatch.delenv('DASHSCOPE_API_KEY', raising=False)
    monkeypatch.delenv('ZHUYING_REVIEW_MODEL', raising=False)
    monkeypatch.delenv('PANJIAN_REVIEW_MODEL', raising=False)
    reviewer = visual_review.QwenReviewer.from_environment()
    assert reviewer.api_key == 'file-key' and reviewer.model == 'qwen-test'
    monkeypatch.setenv('DASHSCOPE_API_KEY', 'process-key')
    assert visual_review.QwenReviewer.from_environment().api_key == 'process-key'
    monkeypatch.setenv('PANJIAN_REVIEW_MODEL', 'legacy-process-model')
    assert visual_review.QwenReviewer.from_environment().model == 'legacy-process-model'
    monkeypatch.setenv('ZHUYING_REVIEW_MODEL', 'current-process-model')
    assert visual_review.QwenReviewer.from_environment().model == 'current-process-model'


def test_qwen_workspace_base_url_uses_the_same_key(monkeypatch):
    base = 'https://ws-example.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    monkeypatch.setenv('DASHSCOPE_API_KEY', 'workspace-key')
    monkeypatch.setenv('DASHSCOPE_BASE_URL', base + '/')
    reviewer = visual_review.QwenReviewer.from_environment()
    assert reviewer.endpoint == base + '/chat/completions'
    assert reviewer.api_key == 'workspace-key'
