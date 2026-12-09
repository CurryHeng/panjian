import subprocess

import imageio_ffmpeg
import pytest

from app.quality import inspect_export


@pytest.fixture
def render(tmp_path):
    def make(audio=True, gain=1):
        path = tmp_path / f'clip-{audio}-{gain}.mp4'
        args = ['-f', 'lavfi', '-i', 'color=c=blue:s=160x120:r=30:d=1']
        if audio:
            args += ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-af', f'volume={gain}', '-c:a', 'aac']
        args += ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-t', '1', str(path)]
        subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-v', 'error', *args], check=True, capture_output=True)
        return path
    return make


def test_full_decode_and_levels_do_not_modify_output(render):
    path = render()
    before = path.read_bytes()
    report = inspect_export(path, [dict(start=0,end=2,speed=2)], expect_audio=True)
    assert report['status'] == 'passed'
    checks = {c['name']:c for c in report['checks']}
    assert checks['full_decode']['status'] == 'passed'
    assert checks['audio_level']['max_volume_dbfs'] < -10
    assert checks['audio_level']['mean_volume_dbfs'] < checks['audio_level']['max_volume_dbfs']
    assert path.read_bytes() == before


def test_duration_warning_and_deliberate_silence(render):
    path = render(gain=0)
    report = inspect_export(path, [dict(start=0,end=4)])
    assert report['status'] == 'passed_with_warnings'
    checks = {c['name']:c for c in report['checks']}
    assert checks['duration']['status'] == 'warning'
    assert checks['audio_level']['status'] == 'warning'


def test_silent_video_allowed_but_expected_music_required(render):
    path = render(audio=False)
    assert inspect_export(path, [dict(start=0,end=1)])['status'] == 'passed'
    report = inspect_export(path, [dict(start=0,end=1)], expect_audio=True)
    assert report['status'] == 'failed'
    assert next(c for c in report['checks'] if c['name']=='audio_presence')['status'] == 'failed'


def test_timeout_does_not_claim_pass(render):
    report = inspect_export(render(), [dict(start=0,end=1)], timeout=0)
    assert report['status'] == 'incomplete'
    assert next(c for c in report['checks'] if c['name']=='full_decode')['status'] == 'incomplete'


def test_unreadable_render_fails(tmp_path):
    path = tmp_path/'broken.mp4'
    path.write_bytes(b'not a video')
    assert inspect_export(path, [dict(start=0,end=1)])['status'] == 'failed'
