"""Local FFmpeg operations; source footage is never modified."""
import math
import subprocess
from pathlib import Path

import imageio_ffmpeg
from app.speed import speed_sections, clip_duration, atempo_chain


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


def transition_boundaries(clips, transitions):
    supplied = list(transitions or [])
    lengths = [clip_duration(clip) for clip in clips]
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


def _transition_parts(parts, clips, edges, directory, crf):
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
        length = clip_duration(clips[i]) - incoming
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
        run_ffmpeg([*args, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', crf,
                    '-pix_fmt', 'yuv420p', '-t', length, output])
        rendered.append(output)
    return rendered


def _catch_zoom_filter(highlight, section, size):
    # Evaluate the same smoothstep on source time in both the preview and export.
    relative = section['start'] - highlight['impact']
    clock = f'(it+({relative:.9f}))'
    before, after = highlight.get('slow_before'), highlight.get('slow_after')
    if before is not None:
        enter = f'clip(({clock}+{before + .18:.6f})/.18,0,1)'
        leave = f'clip(({clock}-{after:.6f})/.12,0,1)'
    else:
        enter = f'clip(({clock}+0.46)/0.34,0,1)'
        leave = f'clip(({clock}-0.18)/0.28,0,1)'
    smooth = lambda u: f'({u}*{u}*(3-2*{u}))'
    amount = highlight['zoom'] - 1
    zoom = f"1+{amount:.6f}*({smooth(enter)}-{smooth(leave)})"
    width, height = (value // 2 * 2 for value in size)
    def center(axis):
        track = highlight.get('track') or []
        if not track:
            return f'{highlight[axis]:.9f}'
        source_time = f'(it+{section["start"]:.9f})'
        terms = [f'{track[0][axis]:.9f}']
        for first, second in zip(track, track[1:]):
            delta = second[axis] - first[axis]
            terms.append(f'({delta:.9f})*clip(({source_time}-{first["time"]:.9f})/'
                         f'{second["time"]-first["time"]:.9f},0,1)')
        return '(' + '+'.join(terms) + ')'

    x, y = (center(axis) for axis in ('x', 'y'))
    return (f"setpts=PTS-STARTPTS,fps=30,scale=iw*2:ih*2:flags=bicubic,"
            f"zoompan=z='{zoom}':x='clip(iw*{x}-iw/(2*zoom),0,iw-iw/zoom)':"
            f"y='clip(ih*{y}-ih/(2*zoom),0,ih-ih/zoom)':d=1:s={width}x{height}:fps=30,")


def _encode_section(source, section, output, framing, *, scale, audio, gain=1, crf='21'):
    speed = section['speed']
    duration = section['end'] - section['start']
    length = duration / speed
    # None keeps the single-source audio policy. Mixed batches need matching streams.
    silence = ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'] if audio is False else []
    track = '1:a:0' if silence else '0:a:0?'
    channels = ['-ac', '2'] if audio is not None else []
    run_ffmpeg(['-y', '-filter_threads', '2', '-ss', section['start'], '-t', duration, '-i', source,
                    *silence, '-map', '0:v:0', '-map', track, *channels,
                    '-vf', f'{framing}setpts=(PTS-STARTPTS)/{speed},{scale},setsar=1,fps=30,'
                           f'tpad=stop_mode=clone:stop_duration={min(length, 1):.9f}',
                    '-af', 'asetpts=PTS-STARTPTS,' + atempo_chain(speed) + f',volume={gain:.6f},apad',
                    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', crf,
                    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', *channels,
                    '-t', length, output])


def _concat(parts, output, durations=None):
    # Only generated, fixed ASCII names appear in the concat file.
    manifest = output.with_suffix('.txt')
    lines = []
    for index, part in enumerate(parts):
        lines.append(f"file '{part.name}'")
        if durations is not None and index < len(parts) - 1:
            lines.append(f'duration {durations[index]:.9f}')
    manifest.write_text('\n'.join(lines), encoding='utf-8')
    run_ffmpeg(['-y', '-f', 'concat', '-safe', '1', '-i', manifest,
                '-c', 'copy', '-movflags', '+faststart', output])
    manifest.unlink(missing_ok=True)


def export_clips(source, clips, directory, transitions=None, *, resolution='original', quality='standard'):
    crf = {'high': '18', 'standard': '21', 'compact': '26'}[quality]
    limit = {'original': None, '1080': 1920, '720': 1280}[resolution]
    clips = list(clips)
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    multi = isinstance(source, dict)
    audio = {}
    sizes = {}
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
            sizes[sid] = info['size']
            audio[sid] = bool(info.get('audio_codec'))
    if multi or limit:
        if multi:
            width, height = (v - v % 2 for v in sizes[clips[0]['source_id']])
        else:
            info = probe(source)
            width, height = info['width'], info['height']
        if limit:
            ratio = min(1, limit / max(width, height))
            width, height = (max(2, round(v * ratio / 2) * 2) for v in (width, height))
        scale = (f'scale={width}:{height}:force_original_aspect_ratio=decrease:'
                 f'force_divisible_by=2,pad={width}:{height}:(ow-iw)/2:(oh-ih)/2')
    include_audio = any(audio.values())
    edges = transition_boundaries(clips, transitions)
    with_transitions = any(overlap for _, overlap in edges)
    size = None
    if not multi and any(clip.get('catch_highlight') or clip.get('focus_highlight') for clip in clips):
        metadata = probe(source)
        size = metadata['width'], metadata['height']
    parts, durations = [], []
    for i, clip in enumerate(clips):
        sid = clip.get('source_id')
        path = source[sid] if multi else source
        if multi:
            size = sizes[sid]
        sections = speed_sections(clip)
        segment_paths, segment_durations = [], []
        for j, section in enumerate(sections):
            part = directory / f'part-{i:04d}-{j:02d}.mp4'
            highlight = clip.get('catch_highlight') or clip.get('focus_highlight')
            framing = _catch_zoom_filter(highlight, section, size) if highlight else ''
            _encode_section(path, section, part, framing, scale=scale, crf=crf, gain=clip.get('gain', 1),
                            audio=audio[sid] if include_audio else None)
            segment_paths.append(part)
            segment_durations.append((section['end'] - section['start']) / section['speed'])
        if with_transitions and len(sections) > 1:
            part = directory / f'clip-{i:04d}.mp4'
            _concat(segment_paths, part, segment_durations)
            for segment in segment_paths:
                segment.unlink()
            parts.append(part)
            durations.append(sum(segment_durations))
        else:
            parts.extend(segment_paths)
            durations.extend(segment_durations)
    assembled = _transition_parts(parts, clips, edges, directory, crf) if with_transitions else parts
    if with_transitions:
        durations = [length - (edges[i - 1][1] if i else 0) for i, length in enumerate(durations)]
    output = directory / 'highlight.mp4'
    _concat(assembled, output, durations)
    probe(output)
    for part in set(parts + assembled):
        part.unlink(missing_ok=True)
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


def music_waveform(path):
    """Downsample peak levels in FFmpeg without loading decoded tracks into memory."""
    duration = probe_audio(path)['duration']
    block = max(80, math.ceil(duration * 8000 / 24000))
    filters = (f'aresample=8000,asetnsamples=n={block},'
               'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level,'
               'ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-')
    result = subprocess.run(
        [imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-v', 'error', '-i', str(path),
         '-vn', '-af', filters, '-f', 'null', '-'], capture_output=True, timeout=60,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    peaks = [round(min(1, 10 ** (float(line.split(b'=')[1]) / 20)), 4)
             for line in result.stdout.splitlines() if line.startswith(b'lavfi.astats.Overall.Peak_level=')]
    if result.returncode or not peaks:
        raise ValueError('无法读取音频波形')
    return {'step': block / 8000, 'peaks': peaks}


def mix_music(video, music, settings, directory):
    """Mix into a new file; use encoded duration so fades end with the picture."""
    duration = probe(video)['duration']
    reader = imageio_ffmpeg.read_frames(str(video))
    try:
        has_audio = bool(next(reader).get('audio_codec'))
    finally:
        reader.close()
    offset = min(settings.get('timeline_start') or 0, duration)
    length = min(settings.get('duration') or duration, duration - offset)
    fade_in = min(settings['fade_in'], length / 2)
    fade_out = min(settings['fade_out'], length / 2)
    # Seeking a looped input can leave gaps in its timestamps at each wrap.
    # Count decoded samples so the trim and fades end at the requested frame.
    bg = (f"[1:a:0]aresample=48000,asetpts=N/SR/TB,atrim=end_sample={max(1, round(length*48000))},"
          f"volume={settings['music_volume'] if length else 0}")
    if fade_in:
        bg += f',afade=t=in:st=0:d={fade_in:.6f}'
    if fade_out:
        bg += f',afade=t=out:st={length-fade_out:.6f}:d={fade_out:.6f}'
    graph = bg + f',adelay={round(offset*1000)}:all=1,apad=whole_dur={duration}[bg];'
    if has_audio:
        graph += (f"[0:a:0]volume={settings['original_volume']}[original];"
                  '[original][bg]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.95:latency=1[a]')
    else:
        graph += '[bg]alimiter=limit=0.95:latency=1[a]'
    mixed = Path(directory) / 'mixed.mp4'
    # Projects saved before clip editing looped their music to the end of the video.
    loop = ['-stream_loop', '-1'] if settings.get('loop') or settings.get('duration') is None else []
    run_ffmpeg(['-y', '-i', video, *loop, '-ss', settings['start'],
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
    edges = transition_boundaries(clips, transitions)
    cursor = 0.0
    result = []
    for i, clip in enumerate(clips):
        if i:
            cursor -= edges[i - 1][1]
        length = clip_duration(clip)
        result.append(dict(id=clip['id'], source_start=clip['start'], source_end=clip['end'],
                           speed=clip.get('speed', 1), speed_plan=speed_sections(clip), output_start=cursor, output_end=cursor + length))
        if "source_id" in clip:
            result[-1]["source_id"] = clip["source_id"]
        cursor += length
    return result
