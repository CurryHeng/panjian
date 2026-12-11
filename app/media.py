"""Local FFmpeg operations; source footage is never modified."""
import math
import subprocess
from pathlib import Path

import imageio_ffmpeg


def run_ffmpeg(arguments, timeout=1800):
    command = [imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-hide_banner', *map(str, arguments)]
    result = subprocess.run(command, capture_output=True, timeout=timeout,
                            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if result.returncode:
        raise ValueError('视频处理失败：格式不受支持、素材损坏或编码器无法处理。')


def probe(path):
    reader = imageio_ffmpeg.read_frames(str(path))
    try:
        metadata = next(reader)
        duration = float(metadata.get('duration', 0))
        width, height = metadata['size']
        if not math.isfinite(duration) or duration <= 0 or width <= 0 or height <= 0:
            raise ValueError('视频时长或尺寸无效')
        return {'duration': duration, 'width': width, 'height': height}
    except Exception as exc:
        raise ValueError('无法读取视频，请使用完整、可播放的 MP4/MOV/WebM 文件。') from exc
    finally:
        reader.close()


def _boundaries(clips, transitions):
    supplied = list(transitions or [])
    lengths = [(clip['end'] - clip['start']) / clip.get('speed', 1) for clip in clips]
    result = []
    for i in range(len(clips) - 1):
        item = supplied[i] if i < len(supplied) else {}
        effect = item.get('effect', 'cut')
        duration = float(item.get('duration', 0))
        if effect not in ('cut', 'fade', 'slideleft', 'fadeblack', 'wipeleft'):
            raise ValueError('不支持的转场效果')
        if not math.isfinite(duration) or duration < 0:
            raise ValueError('转场时长无效')
        overlap = 0 if effect == 'cut' else min(duration, lengths[i] / 2, lengths[i + 1] / 2)
        result.append((effect, overlap))
    return result


def _transition_parts(parts, clips, edges, directory):
    reader = imageio_ffmpeg.read_frames(str(parts[0]))
    try:
        audio = bool(next(reader).get('audio_codec'))
    finally:
        reader.close()
    rendered = []
    for i, part in enumerate(parts):
        incoming = edges[i - 1][1] if i else 0
        effect, overlap = edges[i] if i < len(edges) else ('cut', 0)
        if not (incoming or overlap):
            rendered.append(part)
            continue
        length = (clips[i]['end'] - clips[i]['start']) / clips[i].get('speed', 1) - incoming
        args = ['-y', '-filter_complex_threads', '2', '-ss', incoming, '-i', part]
        graph = [f'[0:v]fps=30,tpad=stop_mode=clone:stop_duration=1,trim=duration={length:.9f},'
                 'setpts=PTS-STARTPTS,format=yuv420p[v0]']
        if audio:
            graph.append(f'[0:a]apad,atrim=duration={length:.9f},asetpts=PTS-STARTPTS[a0]')
        video_label, audio_label = '[v0]', '[a0]'
        if overlap:
            args.extend(['-t', overlap, '-i', parts[i + 1]])
            graph.extend(['[1:v]fps=30,setpts=PTS-STARTPTS,format=yuv420p[v1]',
                          f'[v0][v1]xfade=transition={effect}:duration={overlap:.9f}:'
                          f'offset={max(0, length - overlap):.9f}[v]'])
            video_label = '[v]'
            if audio:
                graph.extend([f'[1:a]apad,atrim=duration={overlap:.9f},asetpts=PTS-STARTPTS[a1]',
                              f'[a0][a1]acrossfade=d={overlap:.9f}[a]'])
                audio_label = '[a]'
        output = directory / f'joined-{i:04d}.mp4'
        args.extend(['-filter_complex', ';'.join(graph), '-map', video_label])
        if audio:
            args.extend(['-map', audio_label, '-c:a', 'aac', '-ar', '48000'])
        run_ffmpeg([*args, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
                    '-pix_fmt', 'yuv420p', '-t', length, output])
        rendered.append(output)
    return rendered


def export_clips(source, clips, directory, transitions=None):
    clips = list(clips)
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    multi = isinstance(source, dict)
    audio = {}
    scale = 'scale=trunc(iw/2)*2:trunc(ih/2)*2'
    if multi:
        for clip in clips:
            sid = clip['source_id']
            if sid in audio:
                continue
            reader = imageio_ffmpeg.read_frames(str(source[sid]))
            try:
                info = next(reader)
            finally:
                reader.close()
            if not audio:
                width, height = (v - v % 2 for v in info['size'])
                scale = (f'scale={width}:{height}:force_original_aspect_ratio=decrease:'
                         f'force_divisible_by=2,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2')
            audio[sid] = bool(info.get('audio_codec'))
    include_audio = any(audio.values())
    parts = []
    for index, clip in enumerate(clips):
        part = directory / f'part-{index:04d}.mp4'
        speed = clip.get('speed', 1)
        if not math.isfinite(speed) or not 0.5 <= speed <= 2:
            raise ValueError('片段速度需在 0.5 到 2 倍之间')
        sid = clip.get('source_id')
        duration = clip['end'] - clip['start']
        args = ['-y', '-ss', clip['start'], '-t', duration, '-i', source[sid] if multi else source]
        track = '0:a:0?'
        if include_audio and not audio[sid]:
            args.extend(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'])
            track = '1:a:0'
        args.extend(['-map', '0:v:0', '-map', track])
        if multi and include_audio:
            args.extend(['-ac', '2'])
        audio_filter = f'asetpts=PTS-STARTPTS,atempo={speed}'
        if include_audio:
            audio_filter += ',apad'
        run_ffmpeg([*args, '-vf', f'setpts=(PTS-STARTPTS)/{speed},{scale},setsar=1,fps=30',
                    '-af', audio_filter, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
                    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', '-t', duration / speed, part])
        parts.append(part)
    edges = _boundaries(clips, transitions)
    assembled = (_transition_parts(parts, clips, edges, directory)
                 if any(overlap for _, overlap in edges) else parts)
    # Only generated, fixed ASCII names appear in the concat file.
    manifest = directory / 'concat.txt'
    manifest.write_text('\n'.join(f"file '{p.name}'" for p in assembled), encoding='utf-8')
    output = directory / 'highlight.mp4'
    run_ffmpeg(['-y', '-f', 'concat', '-safe', '1', '-i', manifest,
                '-c', 'copy', '-movflags', '+faststart', output])
    probe(output)
    for part in set(parts + assembled):
        part.unlink(missing_ok=True)
    manifest.unlink(missing_ok=True)
    return output


def probe_audio(path):
    """Read audio metadata with the same bundled FFmpeg used by exports."""
    import re
    result = subprocess.run(
        [imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-hide_banner', '-i', str(path),
         '-map', '0:a:0', '-t', '0.1', '-f', 'null', '-'],
        capture_output=True, timeout=30,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    text = result.stderr.decode('utf-8', errors='replace')
    duration = re.search(r'Duration: (\d+):(\d+):(\d+(?:\.\d+)?)', text)
    if result.returncode or not duration or 'Audio:' not in text:
        raise ValueError('无法读取音乐，请选择完整、可播放的音频文件')
    hours, minutes, seconds = map(float, duration.groups())
    value = hours * 3600 + minutes * 60 + seconds
    if not math.isfinite(value) or value <= 0:
        raise ValueError('音乐时长无效')
    return {'duration': value}


def mix_music(video, music, settings, directory):
    """Mix into a new file; use encoded duration so fades end with the picture."""
    duration = probe(video)['duration']
    reader = imageio_ffmpeg.read_frames(str(video))
    try:
        has_audio = bool(next(reader).get('audio_codec'))
    finally:
        reader.close()
    fade_in = min(settings['fade_in'], duration / 2)
    fade_out = min(settings['fade_out'], duration / 2)
    bg = (f"[1:a:0]atrim=duration={duration},asetpts=PTS-STARTPTS,"
          f"volume={settings['music_volume']}")
    if fade_in:
        bg += f',afade=t=in:st=0:d={fade_in}'
    if fade_out:
        bg += f',afade=t=out:st={duration-fade_out}:d={fade_out}'
    graph = bg + '[bg];'
    if has_audio:
        graph += (f"[0:a:0]volume={settings['original_volume']}[original];"
                  '[original][bg]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.95:latency=1[a]')
    else:
        graph += '[bg]alimiter=limit=0.95:latency=1[a]'
    mixed = Path(directory) / 'mixed.mp4'
    run_ffmpeg(['-y', '-i', video, '-stream_loop', '-1', '-ss', settings['start'],
                '-i', music, '-filter_complex', graph, '-map', '0:v:0', '-map', '[a]',
                '-c:v', 'copy', '-c:a', 'aac', '-ar', '48000', '-ac', '2',
                '-t', duration, '-movflags', '+faststart', mixed])
    probe(mixed)
    mixed.replace(video)
    return Path(video)


def analyze_beats(path, start=0, duration=60):
    """Estimate audible onsets, not action highlights or guaranteed musical beats.

    Decode a bounded window, following the same loop/start rules as music export.
    Working memory stays under 12 MB even at the 180-second API limit.
    """
    import numpy as np
    if not all(math.isfinite(v) for v in (start, duration)) or start < 0 or not 0 < duration <= 180:
        raise ValueError('节拍分析窗口需在 0 到 180 秒之间')
    result = subprocess.run(
        [imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-v', 'error',
         '-stream_loop', '-1', '-ss', str(start), '-i', str(path), '-t', str(duration),
         '-vn', '-af', f'asetpts=PTS-STARTPTS,atrim=duration={duration}',
         '-ac', '1', '-ar', '8000', '-f', 'f32le', '-'],
        capture_output=True, timeout=60,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if result.returncode:
        raise ValueError('音乐节拍分析失败，请更换音频重试')
    samples = np.frombuffer(result.stdout, dtype='<f4')[:int(duration * 8000)]
    frames = len(samples) // 80
    if frames < 3:
        return {'beats': [], 'duration': duration, 'method': 'energy-onset'}
    energy = np.sqrt(np.mean(samples[:frames * 80].reshape(-1, 80) ** 2, axis=1))
    onset = np.maximum(0, energy - np.concatenate(([0], energy[:-1])))
    threshold = max(float(np.percentile(onset, 85)), float(onset.max()) * 0.12, 0.001)
    candidates = [i for i in range(1, frames - 1)
                  if onset[i] > threshold and onset[i] >= onset[i-1] and onset[i] >= onset[i+1]]
    # Strongest onset wins within 220 ms; sort back into playback order.
    chosen = []
    occupied = np.zeros(frames, dtype=bool)
    for i in sorted(candidates, key=lambda i: float(onset[i]), reverse=True):
        if not occupied[i]:
            chosen.append(round(i * 0.01, 3))
            occupied[max(0, i-21):min(frames, i+22)] = True
    return {'beats': sorted(chosen), 'duration': duration, 'method': 'energy-onset'}


def output_timeline(clips, transitions=None):
    clips = list(clips)
    edges = _boundaries(clips, transitions)
    cursor = 0.0
    result = []
    for i, clip in enumerate(clips):
        if i:
            cursor -= edges[i - 1][1]
        length = (clip['end'] - clip['start']) / clip.get('speed', 1)
        result.append(dict(id=clip['id'], source_start=clip['start'], source_end=clip['end'],
                           speed=clip.get('speed', 1), output_start=cursor, output_end=cursor + length))
        if "source_id" in clip:
            result[-1]["source_id"] = clip["source_id"]
        cursor += length
    return result
