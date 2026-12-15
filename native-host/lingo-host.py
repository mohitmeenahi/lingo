#!/usr/bin/env python3
"""Lingo optional Native Messaging companion host (macOS/Linux).
Uses locally installed yt-dlp + ffmpeg strictly in AUDIO-ONLY mode
(2-min primer -> 5-min -> 10-min with 5s overlap), streaming <=512KB
base64 frames per 1MB Chromium Native Messaging message limit.
Never downloads video streams unless user has only muxed formats, in which
case it picks the lowest-bitrate muxed format, strips audio locally, and
deletes temporary files immediately.
"""
import base64
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile

PART_RAW_BYTES = 384 * 1024  # ~512KB base64, safely under Chrome 1MB limit

EXTRA_BIN_DIRS = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/Library/Frameworks/Python.framework/Versions/Current/bin',
    '/Library/Frameworks/Python.framework/Versions/3.14/bin',
    '/Library/Frameworks/Python.framework/Versions/3.13/bin',
    '/Library/Frameworks/Python.framework/Versions/3.12/bin',
    os.path.expanduser('~/.local/bin'),
]


def mac_env():
    env = os.environ.copy()
    parts = [d for d in EXTRA_BIN_DIRS if os.path.isdir(d)]
    cur = env.get('PATH', '')
    if cur:
        parts.extend(cur.split(os.pathsep))
    dedup = []
    for p in parts:
        if p and p not in dedup:
            dedup.append(p)
    env['PATH'] = os.pathsep.join(dedup)
    return env


def resolve_bin(name):
    found = shutil.which(name, path=mac_env()['PATH'])
    if found:
        return found
    for d in EXTRA_BIN_DIRS:
        cand = os.path.join(d, name)
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None


def send(obj):
    raw = json.dumps(obj, separators=(',', ':')).encode('utf-8')
    sys.stdout.buffer.write(struct.pack('<I', len(raw)))
    sys.stdout.buffer.write(raw)
    sys.stdout.buffer.flush()


def recv():
    header = sys.stdin.buffer.read(4)
    if len(header) < 4:
        return None
    length = struct.unpack('<I', header)[0]
    if length <= 0 or length > 4 * 1024 * 1024:
        return None
    payload = sys.stdin.buffer.read(length)
    return json.loads(payload.decode('utf-8'))


def chunk_windows(duration, start_at=0.0):
    schedule = [120, 300, 600]
    windows = []
    t = max(0.0, float(start_at))
    step = 0
    while t < duration - 0.25:
        span = schedule[min(step, len(schedule) - 1)]
        step += 1
        end = min(duration, t + span)
        ov_start = max(0.0, t - 5.0)
        ov_end = min(duration, end + 5.0)
        windows.append((ov_start, ov_end, t, end))
        t = end
    return windows or [(0.0, duration, 0.0, duration)]


def parse_ytdlp_duration(stdout_text):
    for line in (stdout_text or '').splitlines():
        if line.startswith('duration='):
            raw = line.split('=', 1)[1].strip()
            try:
                val = float(raw)
                if math.isfinite(val) and val > 0:
                    return val
            except ValueError:
                pass
    return 0.0


def emit_chunk_file(idx, s, e, cs, ce, part_path):
    with open(part_path, 'rb') as fp:
        data = fp.read()
    total_parts = max(1, math.ceil(len(data) / PART_RAW_BYTES))
    send({
        'type': 'chunk-start', 'chunkIndex': idx,
        'mimeType': 'audio/mpeg', 'extension': 'mp3',
        'startSec': s, 'endSec': e, 'coreStartSec': cs, 'coreEndSec': ce,
        'totalParts': total_parts
    })
    for pi in range(total_parts):
        piece = data[pi * PART_RAW_BYTES:(pi + 1) * PART_RAW_BYTES]
        send({
            'type': 'chunk-part', 'chunkIndex': idx, 'partIndex': pi,
            'dataBase64': base64.b64encode(piece).decode('ascii')
        })
    send({'type': 'chunk-end', 'chunkIndex': idx})


def handle_extract(req):
    raw_urls = req.get('urls') if isinstance(req.get('urls'), list) else [req.get('url')]
    urls = []
    seen = set()
    for candidate in raw_urls:
        u = str(candidate or '').strip()
        if u.startswith(('http://', 'https://')) and u not in seen:
            seen.add(u)
            urls.append(u)
    if not urls:
        send({'type': 'error', 'code': 'url_missing'})
        return
    ytdlp = resolve_bin('yt-dlp')
    ffmpeg = resolve_bin('ffmpeg')
    ffprobe = resolve_bin('ffprobe')
    if not ytdlp or not ffmpeg:
        send({'type': 'error', 'code': 'native_host_missing',
              'detail': 'yt-dlp or ffmpeg not found on PATH'})
        return
    run_env = mac_env()
    fmt = 'bestaudio[ext=m4a]/bestaudio[ext=mp3]/bestaudio/worst[vcodec!=none]/worst'
    start_at = max(0.0, float(req.get('startTimeSec') or 0))
    referer = str(req.get('referer') or '').strip()

    with tempfile.TemporaryDirectory(prefix='lingo-native-') as tmp:
        # 1. Primer-first fast probe + 2-minute section extraction when possible
        chosen_url = ''
        duration = 0.0
        primer_sent = False
        last_err = ''
        for url in urls[:4]:
            # Probe metadata quickly for duration
            meta_cmd = [
                ytdlp, '--no-playlist', '--no-warnings', '--skip-download',
                '--print', 'duration=%(duration)s', url
            ]
            if referer:
                meta_cmd.extend(['--referer', referer])
            meta_proc = subprocess.run(meta_cmd, capture_output=True, text=True, timeout=45, env=run_env)
            if meta_proc.returncode == 0:
                chosen_url = url
                duration = parse_ytdlp_duration(meta_proc.stdout)
                break
            last_err = (meta_proc.stderr or meta_proc.stdout or '')[-240:]

        if not chosen_url:
            chosen_url = urls[0]

        if duration > 150.0:
            # Download and emit the 2-minute primer section immediately before full download
            primer_end = min(duration, start_at + 125.0)
            primer_tpl = os.path.join(tmp, 'primer.%(ext)s')
            primer_cmd = [
                ytdlp, '--no-playlist', '--no-warnings',
                '--concurrent-fragments', '8',
                '--ffmpeg-location', os.path.dirname(ffmpeg),
                '-f', fmt,
                '--download-sections', f'*{max(0.0, start_at - 5.0):.2f}-{primer_end:.2f}',
                '-x', '--audio-format', 'mp3', '--audio-quality', '5',
                '-o', primer_tpl, chosen_url
            ]
            if referer:
                primer_cmd.extend(['--referer', referer])
            p_proc = subprocess.run(primer_cmd, capture_output=True, text=True, timeout=90, env=run_env)
            primer_files = [
                os.path.join(tmp, f) for f in os.listdir(tmp)
                if f.startswith('primer.') and not f.endswith('.part')
            ]
            if p_proc.returncode == 0 and primer_files:
                send({'type': 'manifest', 'durationSec': duration})
                core_end = min(duration, start_at + 120.0)
                ov_start = max(0.0, start_at - 5.0)
                part_path = os.path.join(tmp, 'chunk-000.mp3')
                subprocess.run([
                    ffmpeg, '-y', '-v', 'error', '-i', primer_files[0],
                    '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', part_path
                ], check=True, timeout=60)
                emit_chunk_file(0, ov_start, primer_end, start_at, core_end, part_path)
                primer_sent = True

        # 2. Download full audio (or remaining audio)
        out_tpl = os.path.join(tmp, 'audio.%(ext)s')
        audio_files = []
        ordered_urls = [chosen_url] + [u for u in urls[:4] if u != chosen_url]
        for url in ordered_urls:
            for leftover in os.listdir(tmp):
                if leftover.startswith('audio.'):
                    try:
                        os.remove(os.path.join(tmp, leftover))
                    except OSError:
                        pass
            cmd = [
                ytdlp, '--no-playlist', '--no-warnings',
                '--concurrent-fragments', '8',
                '--ffmpeg-location', os.path.dirname(ffmpeg),
                '-f', fmt,
                '-x', '--audio-format', 'mp3', '--audio-quality', '5',
                '--print', 'after_move:duration=%(duration)s',
                '-o', out_tpl, url
            ]
            if referer:
                cmd.extend(['--referer', referer])
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300, env=run_env)
            audio_files = [
                os.path.join(tmp, f) for f in os.listdir(tmp)
                if f.startswith('audio.') and not f.endswith('.part')
            ]
            if proc.returncode == 0 and audio_files:
                yt_dur = parse_ytdlp_duration(proc.stdout)
                if yt_dur > 0:
                    duration = yt_dur
                break
            last_err = (proc.stderr or proc.stdout or '')[-240:]

        if not audio_files:
            if primer_sent:
                send({'type': 'done', 'durationSec': duration})
                return
            send({'type': 'error', 'code': 'native_no_audio', 'detail': last_err})
            return

        audio_path = audio_files[0]
        if duration <= 0 and ffprobe:
            probe = subprocess.run(
                [ffprobe, '-v', 'error', '-show_entries', 'format=duration',
                 '-of', 'default=noprint_wrappers=1:nokey=1', audio_path],
                capture_output=True, text=True, timeout=30, env=run_env
            )
            try:
                duration = float((probe.stdout or '0').strip() or 0)
            except ValueError:
                duration = 0.0
        if duration <= 0:
            duration = 120.0
        if not primer_sent:
            send({'type': 'manifest', 'durationSec': duration})

        windows = chunk_windows(duration, start_at)
        for idx, (s, e, cs, ce) in enumerate(windows):
            if primer_sent and idx == 0:
                continue
            part_path = os.path.join(tmp, f'chunk-{idx:03d}.mp3')
            subprocess.run([
                ffmpeg, '-y', '-v', 'error',
                '-ss', f'{s:.3f}', '-to', f'{e:.3f}', '-i', audio_path,
                '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', part_path
            ], check=True, timeout=120)
            emit_chunk_file(idx, s, e, cs, ce, part_path)
        send({'type': 'done', 'durationSec': duration})


def main():
    req = recv()
    if not req:
        return
    if req.get('action') == 'ping':
        send({'type': 'pong', 'ytdlp': bool(resolve_bin('yt-dlp')),
              'ffmpeg': bool(resolve_bin('ffmpeg'))})
        return
    if req.get('action') == 'extract':
        try:
            handle_extract(req)
        except Exception as exc:
            send({'type': 'error', 'code': 'native_failed', 'detail': str(exc)[:200]})


if __name__ == '__main__':
    main()
