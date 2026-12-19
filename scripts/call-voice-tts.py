"""One private Kokoro pipeline per call. stdout is length-prefixed PCM only."""
import contextlib
import json
import os
import struct
import subprocess
import sys

os.environ['HF_HUB_OFFLINE'] = '1'
wire = sys.stdout.buffer
with contextlib.redirect_stdout(sys.stderr):
    from kokoro import KPipeline
    import numpy as np

    lang, voice, speed = sys.argv[1:]
    pipeline = KPipeline(lang_code=lang)
    for line in sys.stdin.buffer:
        text = json.loads(line)
        if not isinstance(text, str) or not 0 < len(text) <= 1600:
            raise ValueError('invalid clause')
        parts = []
        for _, _, audio in pipeline(text, voice=voice, speed=float(speed)):
            if audio is not None:
                if hasattr(audio, 'detach'):
                    audio = audio.detach().cpu().numpy()
                parts.append(np.asarray(audio, dtype='<f4').reshape(-1))
                if sum(map(len, parts)) > 1440000:
                    raise ValueError('speech too long')
        raw = np.concatenate(parts).tobytes()
        pcm = subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', '-f', 'f32le',
                              '-ar', '24000', '-ac', '1', '-i', 'pipe:0', '-ar', '48000',
                              '-ac', '1', '-f', 's16le', 'pipe:1'], input=raw,
                             stdout=subprocess.PIPE, check=True, timeout=15).stdout
        wire.write(struct.pack('<I', len(pcm)) + pcm)
        wire.flush()
