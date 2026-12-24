"""One private Kokoro pipeline per call. stdout is length-prefixed 24 kHz PCM only."""
import contextlib
import json
import os
import struct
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
        pcm = (np.clip(np.concatenate(parts), -1, 1) * 32767).astype('<i2').tobytes()
        wire.write(struct.pack('<I', len(pcm)) + pcm)
        wire.flush()
