from app import catch_agent
from app.main import Clip
from app.speed import speed_sections


def test_search_uses_overlapping_source_windows_and_deduplicates(monkeypatch):
    windows = []

    def frames(source, start, end, step, _):
        if step == catch_agent.COARSE_STEP_MS:
            windows.append((start, end))
        # The same event falls in both of the first two windows.
        t = 9000 if start < 9000 else 17000
        return {0: (t - 300, ''), 1: (t, ''), 2: (t + 300, '')}

    def answer(*_):
        return {'events': [
            dict(kind='sky', possession='caught', approach_frame=0, contact_frame=1, control_frame=2, evidence='held'),
            dict(kind='sky', possession='unknown', approach_frame=0, contact_frame=1, control_frame=2, evidence='reachable'),
            dict(kind='sky', possession='caught', approach_frame=0, contact_frame=9, control_frame=2, evidence='invented frame'),
            dict(kind='sky', possession='caught', approach_frame=2, contact_frame=1, control_frame=0, evidence='wrong order'),
        ]}

    monkeypatch.setattr(catch_agent, 'read_frames', frames)
    monkeypatch.setattr(catch_agent, 'ask_model', answer)
    updates = []
    catch_agent.scan_source(None, 'source', 21000, ('sky',), lambda *args: updates.append(args), lambda: False)
    assert windows == [(0, 10000), (8000, 18000), (16000, 21000)]
    done, total, candidates, failures = updates[-1]
    assert done == total == 3 and not failures
    assert [item['contact_ms'] for item in candidates] == [9000, 17000]
    assert all(item['possession']=='caught' for item in candidates)


def test_search_leaves_an_unconfirmed_action_unchecked(monkeypatch):
    frames = {0: (100, ''), 1: (400, ''), 2: (700, '')}
    answer = {'events': [dict(kind='layout', possession='unknown', approach_frame=0,
                              contact_frame=1, control_frame=2, evidence='visible dive')]}
    monkeypatch.setattr(catch_agent, 'read_frames', lambda *_: frames)
    monkeypatch.setattr(catch_agent, 'ask_model', lambda *_: answer)
    updates = []
    catch_agent.scan_source(None, 'source', 1000, ('layout',), lambda *args: updates.append(args), lambda: False)
    assert [item['possession'] for item in updates[-1][2]] == ['unknown']


def test_only_visible_caught_actions_get_editable_slow_motion_and_tracking(monkeypatch):
    frames = {index: (4000 + 100 * index, '') for index in range(16)}
    answer = dict(kind='sky', possession='caught', approach_frame=2, contact_frame=5, control_frame=10,
                  evidence='landing possession', track=[dict(frame=2, box=[300, 250, 400, 490]),
                                                        dict(frame=5, box=[340, 230, 450, 475]),
                                                        dict(frame=10, box=[400, 260, 500, 490])])
    monkeypatch.setattr(catch_agent, 'read_frames', lambda *_: frames)
    monkeypatch.setattr(catch_agent, 'ask_model', lambda *_: answer)
    monkeypatch.setattr(catch_agent, 'verify_possession', lambda *_: (True, 'landing possession'))
    args = (None, 'source', 3700, 5700, 4520, 'sky')
    result = catch_agent.plan_edit(*args)
    assert result['status'] == 'confirmed'
    effect = result['effect']
    assert effect['impact'] == 4.5
    assert effect['track'][0]['x'] < effect['x'] < effect['track'][-1]['x']
    clip = Clip(id='one', start=result['start'], end=result['end'], catch_highlight=effect)
    assert speed_sections(clip.model_dump())[2] == {'start': 4.29, 'end': 4.85, 'speed': .35}
    answer['possession'] = 'missed'
    assert catch_agent.plan_edit(*args)['status'] == 'pending'
    answer['possession'] = 'caught'
    answer['track'][-1]['box'] = [800, 260, 900, 490]
    assert catch_agent.plan_edit(*args)['status'] == 'pending'


def test_possession_requires_a_real_frame_after_landing(monkeypatch):
    sample = {1: (4500, 'contact'), 5: (4900, 'landing'), 9: (5300, 'later')}
    monkeypatch.setattr(catch_agent, 'possession_frames', lambda *_: sample)
    answer = {'possession': 'caught', 'proof_frame': 1, 'evidence': 'held'}
    monkeypatch.setattr(catch_agent, 'ask_model', lambda *_: answer)
    assert not catch_agent.verify_possession(None, sample, {}, 4500, 4900, '')[0]
    answer['proof_frame'] = 9
    assert catch_agent.verify_possession(None, sample, {}, 4500, 4900, '')[0]
    answer['possession'] = 'missed'
    assert not catch_agent.verify_possession(None, sample, {}, 4500, 4900, '')[0]
