"""Offline smoke test: synthetic speech through real Pipecat and bundled Silero."""
import base64
import json
import subprocess
import sys
from pathlib import Path

wav = subprocess.check_output(['espeak', '--stdout', 'Hey assistant, interactive mode off'])
raw = subprocess.check_output(['ffmpeg', '-loglevel', 'error', '-i', '-', '-ar', '16000',
                               '-ac', '1', '-f', 's16le', '-'], input=wav)
audio = bytes(32000) + raw + bytes(64000)
output = subprocess.check_output([sys.executable, Path(__file__).with_name('call-voice.py')],
                                 input=audio, timeout=30)
events = list(map(json.loads, output.splitlines()))
assert [event['type'] for event in events] == ['ready', 'start', 'turn']
turn = base64.b64decode(events[-1]['pcm'], validate=True)
assert turn == audio[events[-1]['first'] * 1024:events[-1]['last'] * 1024]
# No audible final consonant should be left for the recovery transcriber.
assert max(map(abs, memoryview(audio[events[-1]['last'] * 1024:]).cast('h')), default=0) < 100
assert len(turn) > 16000 and turn in audio and any(turn)
print(f'OK: {len(turn)} bytes of segmented speech')
