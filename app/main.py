"""Single-user local prototype. Do not expose this server on a network."""
import json
import hashlib
import shutil
import subprocess
import logging
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException, UploadFile, Query
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, ConfigDict, model_validator
from starlette.middleware.trustedhost import TrustedHostMiddleware

from app import drafts
from app.media import export_clips, probe, run_ffmpeg, probe_audio, mix_music, analyze_beats, output_timeline, music_waveform
import imageio_ffmpeg
from app.highlights import build_plan, NoHighlights
from app.quality import inspect_export
from app.speed import speed_sections
from app.settings import setting
from app.multisource import validate_sources, select_batch
from app.transitions import Effect, MAX_TRANSITION_SECONDS, plan_transitions

BASE = Path(__file__).resolve().parent
MAX_UPLOAD = 2 * 1024 ** 3
logger = logging.getLogger(__name__)


class SpeedInterval(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra='forbid')
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    speed: float = Field(ge=0.3, le=2)
    source: Literal['detected', 'proxy', 'assumed', 'manual']
    reason: str = Field(default='', max_length=200)


class FocusPoint(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra='forbid')
    time: float = Field(ge=0)
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)


class CatchHighlight(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra='forbid')
    kind: Literal['sky', 'layout']
    impact: float = Field(ge=0)
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)
    zoom: float = Field(ge=1, le=5)
    track: list[FocusPoint] | None = Field(default=None, min_length=2, max_length=7)
    slow_before: float | None = Field(default=None, ge=.05, le=.30)
    slow_after: float | None = Field(default=None, ge=.05, le=.38)
    slow_rate: float | None = Field(default=None, ge=.30, le=1)

    @model_validator(mode='after')
    def valid_effect(self):
        profile = (self.slow_before, self.slow_after, self.slow_rate)
        if any(value is not None for value in profile) and not all(value is not None for value in profile):
            raise ValueError('慢放范围和速度需同时设置')
        if self.track and any(a.time >= b.time for a, b in zip(self.track, self.track[1:])):
            raise ValueError('推进关键帧需要按素材时间排序')
        return self


class DraftFocus(CatchHighlight):
    kind: Literal['sky', 'layout', 'focus']


class Clip(BaseModel):
    source_id: str | None = Field(default=None, max_length=80)
    model_config = ConfigDict(allow_inf_nan=False)
    id: str = Field(min_length=1, max_length=80)
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    title: str = Field(default='', max_length=200)
    notes: str = Field(default='', max_length=4000)
    speed: float = Field(default=1, ge=0.5, le=2)
    gain: float | None = Field(default=None, ge=0, le=1)
    speed_plan: list[SpeedInterval] | None = Field(default=None, max_length=64)
    catch_highlight: CatchHighlight | None = None
    focus_highlight: DraftFocus | None = None
    source: Literal['detected', 'proxy', 'assumed'] | None = None
    turn_ids: list[str] | None = Field(default=None, max_length=200)


class CatchSelection(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra='forbid')
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    kind: Literal['sky', 'layout']
    method: Literal['local', 'qwen'] = 'local'


class AgentSearch(BaseModel):
    model_config = ConfigDict(extra='forbid')
    provider: Literal['ark', 'qwen'] = 'qwen'
    kind: Literal['sky', 'layout', 'both'] = 'both'
    asset_ids: list[str] | None = Field(default=None, min_length=1, max_length=100)


class AgentFocus(BaseModel):
    model_config = ConfigDict(extra='forbid')
    provider: Literal['ark', 'qwen'] = 'qwen'
    kind: Literal['sky', 'layout']
    start_ms: int = Field(ge=0, strict=True)
    end_ms: int = Field(gt=0, strict=True)
    contact_ms: int | None = Field(default=None, ge=0, strict=True)
    asset_id: str | None = None


class MusicMix(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra='forbid')
    music_id: str | None = Field(default=None, pattern=r'^(library|upload)-[0-9a-f]{32}$')
    start: float = Field(default=0, ge=0)
    timeline_start: float | None = Field(default=None, ge=0)
    duration: float | None = Field(default=None, gt=0)
    loop: bool | None = None
    music_volume: float = Field(default=0.7, ge=0, le=1)
    original_volume: float = Field(default=0.35, ge=0, le=1)
    fade_in: float = Field(default=0.5, ge=0, le=10)
    fade_out: float = Field(default=1.5, ge=0, le=10)


class TransitionChoice(BaseModel):
    left: str = Field(min_length=1, max_length=80)
    right: str = Field(min_length=1, max_length=80)
    override: Effect | None = None
    requested_duration: float | None = Field(default=None, ge=2/30, le=MAX_TRANSITION_SECONDS)


class Selections(BaseModel):
    base_revision: int | None = Field(default=None, ge=0)
    transitions: list[TransitionChoice] | None = Field(default=None, max_length=99)
    clips: list[Clip] = Field(max_length=100)
    mix: MusicMix | None = None


def create_app(data_dir=None):
    root = Path(data_dir or setting('ZHUYING_DATA', BASE.parent / 'data')).resolve()
    projects = root / 'projects'
    exports = root / 'exports'
    projects.mkdir(parents=True, exist_ok=True)
    exports.mkdir(parents=True, exist_ok=True)
    music_store = root / 'music'
    music_store.mkdir(parents=True, exist_ok=True)
    music_library = BASE.parent / '素材' / '背景音乐'
    audio_extensions = {'.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg'}
    lock = threading.RLock()
    pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='zhuying-export')
    agent_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='zhuying-agent')
    agent_active = {}

    def read(path):
        if not path.is_file():
            raise HTTPException(404, '找不到项目或任务')
        with lock:
            return json.loads(path.read_text(encoding='utf-8'))

    def write(path, payload):
        with lock:
            temp = path.with_suffix('.tmp')
            temp.write_text(json.dumps(payload, ensure_ascii=False, allow_nan=False), encoding='utf-8')
            # Windows may briefly hold a file open during a background scan.
            for attempt in range(5):
                try:
                    temp.replace(path)
                    break
                except PermissionError as exc:
                    if getattr(exc, 'winerror', None) not in (5, 32, 33) or attempt == 4:
                        raise
                    time.sleep(0.02 * (attempt + 1))

    def identifier(value):
        if len(value) != 32 or any(c not in '0123456789abcdef' for c in value):
            raise HTTPException(404, '找不到项目或任务')
        return value

    def project_path(pid):
        return projects / identifier(pid) / 'project.json'

    def job_path(jid):
        return exports / identifier(jid) / 'job.json'

    # A previous process cannot resume encoder subprocesses safely.
    for path in exports.glob('*/job.json'):
        job = read(path)
        if job['status'] in ('queued', 'running'):
            job.update(status='failed', error='服务已重启，请重新导出。')
            write(path, job)

    @asynccontextmanager
    async def lifespan(app):
        yield
        with lock:
            for cancel in agent_active.values():
                cancel.set()
        agent_pool.shutdown(wait=True)
        pool.shutdown(wait=True)

    app = FastAPI(title='逐影 · 本地剪辑工作台', lifespan=lifespan)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=['127.0.0.1', 'localhost', 'testserver'])

    @app.exception_handler(RequestValidationError)
    async def validation_error(request, exc):
        # Pydantic error inputs may contain NaN, which JSON cannot encode.
        return JSONResponse({'detail': '片段参数无效，请检查起止时间、字段长度和片段数量。'}, status_code=422)

    @app.middleware('http')
    async def same_origin(request, call_next):
        origin = request.headers.get('origin')
        if request.method not in ('GET', 'HEAD', 'OPTIONS'):
            if request.headers.get('sec-fetch-site') == 'cross-site':
                return JSONResponse({'detail': '不接受跨站操作'}, status_code=403)
            if origin and urlparse(origin).netloc != request.headers.get('host'):
                return JSONResponse({'detail': '不接受跨站操作'}, status_code=403)
        return await call_next(request)

    @app.get('/api/health')
    def health():
        return {'status': 'ok', 'mode': 'local-auto-highlights'}

    def music_paths():
        paths = {}
        if music_library.is_dir():
            for candidate in sorted(music_library.iterdir()):
                if (candidate.is_file() and not candidate.is_symlink()
                        and candidate.suffix.lower() in audio_extensions):
                    mid = 'library-' + hashlib.sha256(candidate.name.encode('utf-8')).hexdigest()[:32]
                    paths[mid] = candidate
        for candidate in music_store.iterdir():
            if candidate.suffix.lower() in audio_extensions and candidate.is_file():
                paths['upload-' + candidate.stem] = candidate
        return paths

    def music_path(mid):
        candidate = music_paths().get(mid)
        if candidate is None:
            raise HTTPException(404, '找不到音乐，请重新选择或上传')
        return candidate

    def validate_mix(mix):
        if mix.music_id:
            try:
                meta = probe_audio(music_path(mix.music_id))
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc
            if mix.start >= meta['duration']:
                raise HTTPException(422, '音乐起点必须小于音乐时长')
            if not mix.loop and mix.duration is not None and mix.start + mix.duration > meta['duration'] + 1e-6:
                raise HTTPException(422, '音乐片段超出音频素材范围')

    @app.get('/api/music')
    def list_music():
        result = []
        for mid, candidate in music_paths().items():
            try:
                meta = probe_audio(candidate)
                label = candidate.name
                if mid.startswith('upload-'):
                    info = candidate.with_suffix('.json')
                    if info.exists():
                        label = read(info)['name']
                result.append(dict(id=mid, name=label, **meta,
                                   url=f'/api/music/{mid}/audio'))
            except ValueError:
                continue
        return result

    @app.get('/api/music/{mid}/beats')
    def music_beats(mid: str, start: float = Query(default=0, ge=0, allow_inf_nan=False),
                    duration: float = Query(default=60, gt=0, le=180, allow_inf_nan=False)):
        source = music_path(mid)
        try:
            if start >= probe_audio(source)['duration']:
                raise ValueError('音乐起点必须小于音乐时长')
            return analyze_beats(source, start, duration)
        except (ValueError, subprocess.TimeoutExpired) as exc:
            raise HTTPException(422, '音乐分析失败，请检查音频或缩短分析时长') from exc

    @app.get('/api/music/{mid}/waveform')
    def waveform(mid: str):
        try:
            return music_waveform(music_path(mid))
        except (ValueError, subprocess.TimeoutExpired) as exc:
            raise HTTPException(422, '无法读取音频波形') from exc

    @app.get('/api/music/{mid}/audio')
    def music_audio(mid: str):
        return FileResponse(music_path(mid))

    @app.post('/api/music')
    def upload_music(file: UploadFile):
        suffix = Path(file.filename or '').suffix.lower()
        target = music_store / (uuid.uuid4().hex + suffix)
        try:
            if suffix not in audio_extensions:
                raise HTTPException(422, '请选择 MP3、WAV、M4A、AAC、FLAC 或 OGG 音乐')
            total = 0
            with target.open('wb') as output:
                while chunk := file.file.read(1024 * 1024):
                    total += len(chunk)
                    if total > 100 * 1024 ** 2:
                        raise HTTPException(413, '背景音乐上限为 100 MiB')
                    output.write(chunk)
            meta = probe_audio(target)
            name = Path(file.filename).name
            write(target.with_suffix('.json'), {'name': name})
            mid = 'upload-' + target.stem
            return dict(id=mid, name=name, **meta, url=f'/api/music/{mid}/audio')
        except (HTTPException, ValueError) as exc:
            target.unlink(missing_ok=True)
            if isinstance(exc, HTTPException):
                raise
            raise HTTPException(422, str(exc)) from exc
        finally:
            file.file.close()

    @app.get('/api/projects')
    def list_projects():
        return sorted([read(p) for p in projects.glob('*/project.json')],
                      key=lambda p: p['created_at'], reverse=True)

    @app.post('/api/projects')
    def upload(file: UploadFile, auto: bool = False):
        from datetime import datetime, timezone
        pid = uuid.uuid4().hex
        directory = projects / pid
        directory.mkdir()
        suffix = Path(file.filename or '').suffix.lower()
        if suffix not in ('.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v'):
            directory.rmdir()
            raise HTTPException(422, '请选择 MP4、MOV、MKV、WebM、AVI 或 M4V 视频')
        source = directory / ('source' + suffix)
        try:
            total = 0
            with source.open('wb') as stream:
                while chunk := file.file.read(1024 * 1024):
                    total += len(chunk)
                    if total > MAX_UPLOAD:
                        raise HTTPException(413, '本地原型单个视频上限为 2 GiB')
                    stream.write(chunk)
            metadata = probe(source)
            project = {'id': pid, 'name': Path(file.filename).name, **metadata,
                       'bytes': total, 'source_name': source.name, 'clips': [],
                       'created_at': datetime.now(timezone.utc).isoformat(),
                       'selection_mode': 'manual'}
            write(directory / 'project.json', project)
            if auto:
                queue_job(project, automatic=True)
            return project
        except (ValueError, HTTPException) as exc:
            source.unlink(missing_ok=True)
            directory.rmdir()
            if isinstance(exc, HTTPException):
                raise
            raise HTTPException(422, str(exc)) from exc
        finally:
            file.file.close()

    @app.get('/api/projects/{pid}')
    def get_project(pid: str):
        return read(project_path(pid))

    def ensure_idle(pid):
        for path in exports.glob('*/job.json'):
            task = read(path)
            if task['project_id'] == pid and task['status'] in ('queued', 'running'):
                raise HTTPException(409, '正在处理此项目，请稍后再操作')

    @app.post('/api/projects/{pid}/candidates')
    def candidates(pid: str, request: drafts.Search):
        path = project_path(pid)
        return drafts.search(read(path), path.parent, request)

    @app.post('/api/projects/{pid}/drafts')
    def draft(pid: str, request: drafts.DraftRequest):
        path = project_path(pid)
        result = drafts.generate(read(path), request, directory=path.parent)
        drafts.check_revision(read(path), request.base_revision)
        return result

    @app.post('/api/batches')
    def new_batch(target: int = Query(60, ge=1)):
        from datetime import datetime, timezone
        pid = uuid.uuid4().hex
        path = project_path(pid)
        path.parent.mkdir()
        project = dict(id=pid, revision=0, name='未命名项目', sources=[], clips=[], target=target,
                       duration=0, width=0, height=0, bytes=0, selection_mode='manual',
                       created_at=datetime.now(timezone.utc).isoformat())
        write(path, project)
        return project

    def update_batch(project):
        project["revision"] = project.get("revision", 0) + 1
        sources = project['sources']
        first = sources[0] if sources else {}
        project.update(name=f"混剪 · {first.get('name', '等待上传')} · {len(sources)} 条",
                       bytes=sum(s['bytes'] for s in sources),
                       duration=first.get('duration', 0), width=first.get('width', 0),
                       height=first.get('height', 0))

    @app.post('/api/projects/{pid}/sources')
    def add_source(pid: str, file: UploadFile):
        path = project_path(pid)
        read(path)
        suffix = Path(file.filename or '').suffix.lower()
        is_image = suffix in ('.jpg', '.jpeg', '.png', '.webp')
        if not is_image and suffix not in ('.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v'):
            raise HTTPException(422, '不支持此素材格式')
        sid = uuid.uuid4().hex
        dest = path.parent / (sid + suffix)
        source = dest.with_suffix('.mp4') if is_image else dest
        try:
            size = 0
            with dest.open('xb') as stream:
                while chunk := file.file.read(1024 * 1024):
                    size += len(chunk)
                    if size > (20 * 1024 ** 2 if is_image else MAX_UPLOAD):
                        raise HTTPException(413, '单张图片上限为 20 MiB' if is_image else '单个视频上限为 2 GiB')
                    stream.write(chunk)
            if is_image:
                # A short still uses the same preview, trim and export paths as video.
                run_ffmpeg(['-y', '-loop', '1', '-framerate', '30', '-i', dest, '-t', 3, '-an',
                            '-vf', 'scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1',
                            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', source])
            item = dict(source_id=sid, name=Path(file.filename).name, bytes=size,
                        source_name=source.name, status='pending', **probe(source))
            if is_image:
                item.update(kind='image', original_name=dest.name)
            with lock:
                ensure_idle(pid)
                project = read(path)
                if 'sources' not in project:
                    original = {k: project[k] for k in ('name','bytes','duration','width','height','source_name')}
                    original.update(source_id=pid, status='pending')
                    if 'preview_name' in project:
                        original['preview_name'] = project.pop('preview_name')
                    project.pop('source_name')
                    project.update(sources=[original], target=60,
                                   transition_motion={pid: project.get('transition_motion', [])})
                    for clip in project['clips']:
                        clip['source_id'] = pid
                project['sources'].append(item)
                update_batch(project)
                write(path, project)
                return project
        except (HTTPException, ValueError, OSError) as exc:
            dest.unlink(missing_ok=True)
            if is_image:
                source.unlink(missing_ok=True)
            if isinstance(exc, HTTPException):
                raise
            if isinstance(exc, OSError):
                raise HTTPException(507, '写入失败，请检查磁盘空间') from exc
            raise HTTPException(422, str(exc)) from exc
        finally:
            file.file.close()

    def find_source(project, sid):
        if 'sources' not in project and sid in (None, project['id']):
            return project
        for item in project.get('sources', []):
            if sid is None or item['source_id'] == sid:
                return item
        raise HTTPException(404, '素材不存在')

    @app.delete('/api/projects/{pid}/music/{mid}')
    def remove_music(pid: str, mid: str, base_revision: int):
        # Audio files are shared across projects. Only remove this project's reference.
        with lock:
            path = project_path(pid)
            project = read(path)
            ensure_idle(pid)
            drafts.check_revision(project, base_revision)
            music_path(mid)
            removed = project.setdefault('removed_music_ids', [])
            if mid not in removed:
                removed.append(mid)
            if (project.get('mix') or {}).get('music_id') == mid:
                project.pop('mix')
            project['revision'] = base_revision + 1
            write(path, project)
            return project

    @app.delete('/api/projects/{pid}/sources/{sid}')
    def remove_source(pid: str, sid: str, base_revision: int | None = None):
        with lock:
            path = project_path(pid)
            project = read(path)
            ensure_idle(pid)
            if base_revision is not None:
                drafts.check_revision(project, base_revision)
            item = find_source(project, sid)
            if item is project:
                # Older single-video projects store the source on the project itself.
                item = project.copy()
                project.pop('source_name')
                project.pop('preview_name', None)
                project.update(sources=[], clips=[], target=60, transition_motion={})
            else:
                project['sources'].remove(item)
                project['clips'] = [c for c in project['clips'] if c['source_id'] != sid]
                project.get('transition_motion', {}).pop(sid, None)
            project['transitions'] = plan_transitions(project['clips'], project.get('transition_motion'),
                                                      project.get('transitions', []))
            update_batch(project)
            write(path, project)
            for name in (item['source_name'], item.get('original_name'), item.get('preview_name'), sid + '.json'):
                if name:
                    try:
                        (path.parent / name).unlink(missing_ok=True)
                    except OSError:
                        logger.warning('Could not remove cached file %s', name)
            return project

    @app.get('/api/projects/{pid}/thumbnail')
    def thumbnail(pid: str, source_id: str | None = None, at_ms: int = Query(0, ge=0)):
        path = project_path(pid)
        item = find_source(read(path), source_id)
        at = min(at_ms / 1000, max(0, item['duration'] - 0.1))
        cmd = [imageio_ffmpeg.get_ffmpeg_exe(), '-nostdin', '-v', 'error', '-ss', str(at),
               '-i', str(path.parent / item['source_name']), '-an', '-frames:v', '1',
               '-vf', 'scale=320:180:force_original_aspect_ratio=decrease',
               '-f', 'image2pipe', '-vcodec', 'mjpeg', '-']
        try:
            frame = subprocess.run(cmd, capture_output=True, check=True, timeout=15).stdout
        except (subprocess.SubprocessError, OSError) as exc:
            raise HTTPException(422, '无法读取缩略图') from exc
        if not frame:
            raise HTTPException(422, '缩略图为空')
        return Response(frame, media_type='image/jpeg', headers={'Cache-Control': 'private, max-age=3600'})

    @app.get('/api/projects/{pid}/source')
    def source_video(pid: str, source_id: str | None = None):
        path = project_path(pid)
        item = find_source(read(path), source_id)
        directory = path.parent
        source = directory / item['source_name']
        preview_name = item.get('preview_name')
        if not preview_name:
            reader = imageio_ffmpeg.read_frames(str(source))
            try:
                codec = next(reader).get('codec', '')
            finally:
                reader.close()
            if codec in ('hevc', 'h265'):
                preview = directory / (item.get('source_id', 'browser') + '-preview.mp4')
                temp = directory / (uuid.uuid4().hex + '-preview.mp4')
                try:
                    run_ffmpeg(['-y', '-i', source, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', temp])
                    with lock:
                        project = read(path)
                        current = find_source(project, item.get('source_id', pid) if 'sources' in project else None)
                        if not preview.exists():
                            temp.replace(preview)
                        current['preview_name'] = preview_name = preview.name
                        write(path, project)
                finally:
                    temp.unlink(missing_ok=True)
        return FileResponse(directory / (preview_name or item['source_name']))

    @app.post('/api/projects/{pid}/catch-candidates')
    def catch_candidates(pid: str):
        from app.catch_search import find_candidates

        path = project_path(pid)
        project = read(path)
        try:
            return find_candidates(path.parent / project['source_name'], project['duration'])
        except (ImportError, OSError, RuntimeError, ValueError) as exc:
            logger.exception('Local candidate search failed')
            raise HTTPException(422, '本机分析失败，请检查 MediaPipe 依赖、模型和视频') from exc

    @app.post('/api/projects/{pid}/catch-focus')
    def catch_focus(pid: str, choice: CatchSelection):
        from app.catch_search import POSE_MODEL, PoseDetector, framing, local_focus
        from app.visual_review import QwenReviewer, ReviewError

        path = project_path(pid)
        project = read(path)
        source = path.parent / project['source_name']
        if not 0 < choice.end - choice.start <= 7.001 or choice.end > project['duration']:
            raise HTTPException(422, '候选时间范围无效')
        try:
            if choice.method == 'qwen':
                start = round(choice.start * 1000)
                end = round(choice.end * 1000)
                offset = max(0, (end - start - 6000) // 2)
                result = QwenReviewer.from_environment().review(
                    source, start + offset, min(end, start + offset + 6000),
                    source_size=(project['width'], project['height']))
                if not result['subject_box'] or result['contact_ms'] is None:
                    return None
                proposal = dict(kind=choice.kind, impact=result['contact_ms'] / 1000,
                                box=result['subject_box'])
            else:
                detector = PoseDetector(POSE_MODEL)
                try:
                    proposal = local_focus(detector, source, choice.start, choice.end, choice.kind)
                finally:
                    detector.model.close()
            return framing(proposal, project['duration'])
        except ReviewError as exc:
            raise HTTPException(422, str(exc)) from exc
        except (ImportError, OSError, RuntimeError, ValueError) as exc:
            raise HTTPException(422, '无法定位，请手动选择触盘位置') from exc

    def run_agent_scan(path, config, sources, kinds, state, cancel):
        from app.catch_agent import scan_source

        try:
            candidates, failures = [], []
            for index, (sid, source) in enumerate(sources):
                if cancel.is_set():
                    break
                previous_done, previous_total = state['done'], state['total']

                def progress(done, total, found, errors):
                    rows = [dict(row, asset_id=sid) for row in found]
                    failed = [dict(row, asset_id=sid) for row in errors]
                    state.update(done=previous_done + done, total=previous_total + total,
                                 candidates=candidates + rows, failures=failures + failed,
                                 asset_index=index + 1, asset_done=done, asset_total=total)
                    write(path, state)

                scan_source(config, path.parent / source['source_name'], int(source['duration'] * 1000),
                            kinds, progress, cancel.is_set)
                candidates, failures = state['candidates'], state['failures']
            state['status'] = 'cancelled' if cancel.is_set() else 'completed'
        except Exception:
            logger.exception('Agent scan failed')
            state.update(status='failed', error='原片分析中断，请重试。')
        finally:
            with lock:
                agent_active.pop(path, None)
                write(path, state)

    @app.post('/api/projects/{pid}/catch-agent/search', status_code=202)
    def start_agent_search(pid: str, choice: AgentSearch):
        from app.catch_agent import configured_model
        from app.visual_review import ReviewError

        project_file = project_path(pid)
        project = read(project_file)
        sources = drafts.assets(project)
        ids = list(dict.fromkeys(choice.asset_ids or list(sources)))
        if not ids or any(sid not in sources or sources[sid].get('kind') == 'image' for sid in ids):
            raise HTTPException(422, '请从当前项目选择要分析的视频')
        try:
            config = configured_model(choice.provider)
        except ReviewError as exc:
            raise HTTPException(422, str(exc)) from exc
        path = project_file.with_name('agent-search.json')
        kinds = ('sky', 'layout') if choice.kind == 'both' else (choice.kind,)
        with lock:
            if agent_active:
                raise HTTPException(409, '已有原片正在分析，请等待完成或取消。')
            cancel = threading.Event()
            state = dict(status='running', provider=choice.provider, kind=choice.kind, asset_ids=ids,
                         done=0, total=0, candidates=[], failures=[], asset_index=0, asset_count=len(ids))
            write(path, state)
            agent_active[path] = cancel
            agent_pool.submit(run_agent_scan, path, config, [(sid, sources[sid]) for sid in ids],
                              kinds, state, cancel)
        return {'status': 'running'}

    @app.get('/api/projects/{pid}/catch-agent/search')
    def get_agent_search(pid: str):
        project_file = project_path(pid)
        read(project_file)
        path = project_file.with_name('agent-search.json')
        with lock:
            result = read(path) if path.is_file() else {'status': 'idle'}
            if result['status'] == 'running' and path not in agent_active:
                result.update(status='failed', error='服务已经重启，请重新分析。')
            return result

    @app.post('/api/projects/{pid}/catch-agent/cancel')
    def cancel_agent_search(pid: str):
        project_file = project_path(pid)
        read(project_file)
        path = project_file.with_name('agent-search.json')
        with lock:
            if path in agent_active:
                agent_active[path].set()
        return {'status': 'cancelling'}

    @app.post('/api/projects/{pid}/catch-agent/focus')
    def agent_focus(pid: str, choice: AgentFocus):
        from app.catch_agent import configured_model, plan_edit
        from app.visual_review import ReviewError

        path = project_path(pid)
        source = find_source(read(path), choice.asset_id)
        if source.get('kind') == 'image' or not choice.start_ms < choice.end_ms <= round(source['duration'] * 1000):
            raise HTTPException(422, '候选时间范围无效')
        if choice.contact_ms is not None and not choice.start_ms < choice.contact_ms < choice.end_ms:
            raise HTTPException(422, '触盘提示需在候选区间内')
        try:
            return plan_edit(configured_model(choice.provider), path.parent / source['source_name'],
                             choice.start_ms, choice.end_ms, choice.contact_ms, choice.kind)
        except ReviewError as exc:
            raise HTTPException(422, str(exc)) from exc

    @app.put('/api/projects/{pid}/clips')
    def save_clips(pid: str, selection: Selections):
        with lock:
            path = project_path(pid)
            project = read(path)
            if 'sources' in project:
                ensure_idle(pid)
            if selection.base_revision is not None:
                drafts.check_revision(project, selection.base_revision)
            project['revision'] = project.get('revision', 0) + 1
            clips = [c.model_dump(exclude_none=True, exclude={key for key in ('speed','speed_plan','catch_highlight','source','turn_ids') if key not in c.model_fields_set})
                     for c in selection.clips]
            if len({c['id'] for c in clips}) != len(clips):
                raise HTTPException(422, '片段编号不能重复')
            for clip in clips:
                if clip.get('catch_highlight'):
                    clip['catch_highlight'] = {key: value for key, value in clip['catch_highlight'].items()
                                               if value is not None}
                try:
                    speed_sections(clip)
                except ValueError as exc:
                    raise HTTPException(422,str(exc)) from exc
            validate_sources(project, clips)
            if selection.mix is not None:
                validate_mix(selection.mix)
                project['mix'] = selection.mix.model_dump(exclude_none=True)
            choices = project.get('transitions', [])
            if selection.transitions is not None:
                choices = [item.model_dump() for item in selection.transitions]
            project['transitions'] = plan_transitions(clips, project.get('transition_motion'), choices)
            project['clips'] = clips
            write(path, project)
            return project

    def analyze_batch(job, project, path):
        location = project_path(project['id'])
        plans = {}
        motion = project.setdefault('transition_motion', {})
        sources = project['sources']
        job.update(stage='analyzing', total=len(sources))
        for index, item in enumerate(sources, 1):
            sid = item['source_id']
            cache = location.parent / (sid + '.json')
            job.update(current=index, filename=item['name'])
            write(path, job)
            try:
                plan = read(cache) if cache.exists() else None
                turns_enabled = setting('ZHUYING_TURN_PLAN', '1') != '0'
                ramp_enabled = setting('ZHUYING_SPEED_RAMP', '1') != '0'
                if (not plan or ('turns' in plan) != turns_enabled
                        or (turns_enabled and plan.get('speed_ramp', {}).get('enabled') != ramp_enabled)):
                    plan = build_plan(location.parent / item['source_name'], item['duration'])
                    write(cache, plan)
                plans[sid] = plan
                motion[sid] = plan['transition_motion']
                item.update(status='ready', candidates=len(plan['clips']))
            except Exception:
                logger.exception('Source analysis failed: %s', sid)
                item.update(status='failed')
            write(location, project)
        if job.get('append') or not plans:
            project['transitions'] = plan_transitions(project['clips'], motion, project.get('transitions', []))
            write(location, project)
            if not plans:
                raise NoHighlights('素材分析失败，请检查原片后重试。')
            job.update(status='analyzed')
            return
        plan = select_batch(sources, plans, project['target'])
        write(path.parent / 'edit-plan.json', plan)
        if not plan['clips']:
            raise NoHighlights('没有符合条件的自动选段，请切换素材手动标记片段。')
        job['over_target'] = plan['estimated_duration'] > project['target'] + 1e-8
        project.update(revision=project.get('revision', 0)+1, clips=plan['clips'], transitions=plan['transitions'], selection_mode='automatic')
        write(location, project)

    def perform_export(job, project):
        path = job_path(job['id'])
        try:
            job.update(status='running')
            write(path, job)
            base = project_path(project['id']).parent
            if 'sources' in project:
                source = {s['source_id']: base / s['source_name'] for s in project['sources']}
                if job.get('automatic'):
                    analyze_batch(job, project, path)
                    if job['status'] == 'analyzed':
                        write(path, job)
                        return
            else:
                source = base / project['source_name']
            if job.get('automatic') and 'sources' not in project:
                job.update(stage='analyzing')
                write(path, job)
                plan = build_plan(source, project['duration'])
                clips = plan['clips']
                motion = plan.pop('transition_motion', [])
                transitions = plan_transitions(clips, motion)
                plan['transitions'] = transitions
                write(path.parent / 'edit-plan.json', plan)
                if not clips:
                    raise NoHighlights('没有完整候选回合满足成片时间预算；可手动选段。不是识别到比赛没有精彩动作。')
                with lock:
                    current = read(project_path(project['id']))
                    if not current['clips'] and current['selection_mode'] == 'manual':
                        current.update(revision=current.get('revision', 0)+1, clips=clips, selection_mode='automatic', transitions=transitions,
                                       transition_motion=motion)
                        write(project_path(project['id']), current)
                project = dict(project, clips=clips, transitions=transitions)
            if 'sources' in project:
                job['included'] = len({c['source_id'] for c in project['clips']})
                job['total'] = len(project['sources'])
                job['segments'] = len(project['clips'])
            job.update(stage='encoding')
            write(path, job)
            transitions = project.get('transitions')
            output = export_clips(source, project['clips'], path.parent, transitions=transitions, **job.get('options', {}))
            mix = project.get('mix')
            if mix and mix.get('music_id'):
                job.update(stage='mixing')
                write(path, job)
                output = mix_music(output, path.parent / job['music_file'], mix, path.parent)
            write(path.parent / 'render-plan.json', {
                'schema_version': 3 if 'sources' in project else 2, 'project_id': project['id'], 'transitions': transitions or [],
                'clips': project['clips'], 'mix': mix,
                'output_timeline': output_timeline(project['clips'], transitions),
                'music_name': job.get('music_name'), 'output_duration': probe(output)['duration']})
            job.update(stage='checking')
            write(path, job)
            quality = inspect_export(output, project['clips'], transitions=transitions,
                                     expect_audio=bool(mix and mix.get('music_id')))
            write(path.parent / 'quality-report.json', quality)
            job['quality_status'] = quality['status']
            job['quality_url'] = f"/api/jobs/{job['id']}/quality"
            if quality['status'] == 'failed':
                raise ValueError('成片技术检查失败')
            job.update(status='completed', bytes=output.stat().st_size,
                       download_url=f"/api/exports/{job['id']}")
        except NoHighlights as exc:
            job.update(status='no_candidates', error=str(exc))
        except Exception:
            logger.exception('Export failed: %s', job['id'])
            job.update(status='failed', error=('成片技术检查失败，请重新导出并查看质量报告。'
                       if job.get('quality_status') == 'failed' else
                       '导出失败，请确认磁盘空间、片段范围及视频可播放性后重试。'))
        write(path, job)

    def queue_job(project, automatic=False, append=False, preview=False, options=None):
        jid = uuid.uuid4().hex
        job = {'id': jid, 'project_id': project['id'], 'status': 'queued', 'error': None, 'automatic': automatic}
        if options:
            job['options'] = options
        if append:
            job['append'] = True
        if preview:
            job['preview'] = True
        mix = project.get('mix')
        if not append and mix and mix.get('music_id'):
            settings = MusicMix(**mix)
            validate_mix(settings)
            music = music_path(settings.music_id)
            # Each export owns an immutable copy, independent of later settings or library changes.
            job['music_file'] = 'music' + music.suffix.lower()
            job['music_name'] = music.name
            (exports / jid).mkdir()
            shutil.copyfile(music, exports / jid / job['music_file'])
        (exports / jid).mkdir(exist_ok=True)
        write(job_path(jid), job)
        pool.submit(perform_export, dict(job), project)
        return job

    @app.post('/api/projects/{pid}/analyze')
    def analyze(pid: str, target: int | None = Query(None, ge=1), append: bool = False):
        with lock:
            project = read(project_path(pid))
            ensure_idle(pid)
            if not project.get('sources'):
                raise HTTPException(422, '请先上传视频')
            if target is not None:
                project['target'] = target
            return queue_job(project, automatic=True, append=append)

    @app.post('/api/projects/{pid}/exports')
    def start_export(pid: str, preview: bool = False,
                     resolution: Literal['original', '1080', '720'] = 'original',
                     quality: Literal['high', 'standard', 'compact'] = 'standard'):
        with lock:
            project = read(project_path(pid))
            if not project['clips']:
                raise HTTPException(422, '请先添加并保存至少一个片段')
            active = [read(p) for p in exports.glob('*/job.json')]
            if any(j['status'] in ('queued', 'running') for j in active):
                raise HTTPException(409, '已有导出任务，请等待完成后再试')
            return queue_job(project, preview=preview, options=dict(resolution=resolution, quality=quality))

    @app.get('/api/jobs/{jid}/quality')
    def get_quality(jid: str):
        read(job_path(jid))
        return read(job_path(jid).parent / 'quality-report.json')

    @app.get('/api/jobs/{jid}')
    def get_job(jid: str):
        return read(job_path(jid))

    @app.get('/api/projects/{pid}/review-media')
    def review_media(pid: str):
        from app.evaluation import fingerprint
        project=read(project_path(pid))
        project = find_source(project, None)
        source=project_path(pid).parent / project['source_name']
        return dict(sha256=fingerprint(source),duration=project['duration'],name=project['name'])

    @app.get('/api/projects/{pid}/exports')
    def list_exports(pid: str):
        read(project_path(pid))
        paths = sorted(exports.glob('*/job.json'), key=lambda p: p.stat().st_mtime_ns)
        return [j for p in paths if (j := read(p))['project_id'] == pid and not j.get('preview')]

    @app.get('/api/exports/{jid}')
    def download(jid: str, inline: bool = False):
        job = read(job_path(jid))
        if job['status'] != 'completed':
            raise HTTPException(409, '视频尚未生成')
        return FileResponse(job_path(jid).parent / 'highlight.mp4', media_type='video/mp4',
                            filename=None if inline or job.get('preview') else 'zhuying-highlight.mp4')

    @app.get('/')
    def index():
        return FileResponse(BASE / 'static' / 'landing.html')

    @app.get('/workspace')
    def workspace():
        return FileResponse(BASE / 'static' / 'index.html', headers={'Cache-Control': 'no-cache'})

    app.mount('/static', StaticFiles(directory=BASE / 'static', check_dir=False), name='static')
    return app
