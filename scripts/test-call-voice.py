"""Offline smoke test: synthetic speech through real Pipecat and bundled Silero."""
import base64
import json
import subprocess
import sys
from pathlib import Path

wav = subprocess.check_output(['espeak', '--stdout', 'Hey assistant, interactive mode off'])
raw = subprocess.check_output(['ffmpeg', '-loglevel', 'error', '-i', '-', '-ar', '16000',
                               '-ac', '1', '-f', 's16le', '-'], input=wav)
speech = raw + bytes(-len(raw) % 1024)
quiet = b''.join((v // 40).to_bytes(2, 'little', signed=True) for v in memoryview(speech).cast('h'))


def run(*speakers):
    """Every speaker's segments, all talking at once in one worker."""
    length = max(map(len, speakers)) + 160 * 1024
    audio = [a + bytes(length - len(a)) for a in speakers]
    records = b''.join(stream.to_bytes(4, 'little') + a[at:at + 1024]
                       for at in range(0, length, 1024) for stream, a in enumerate(audio))
    output = subprocess.check_output([sys.executable, Path(__file__).with_name('call-voice.py')],
                                     input=records, timeout=120)
    events = list(map(json.loads, output.splitlines()))
    assert events[0]['type'] == 'ready'
    found = []
    for stream, a in enumerate(audio):
        own = [event for event in events[1:] if event['stream'] == stream]
        assert own[-1]['type'] == 'end'
        segments = [event for event in own if event['type'] == 'segment']
        peeks = [event for event in own if event['type'] == 'peek']
        assert peeks and all(p['last'] - p['first'] <= 94 for p in peeks)
        assert {p['start'] for p in peeks} <= {s['first'] for s in segments}
        for segment in segments + peeks:
            pcm = base64.b64decode(segment['pcm'], validate=True)
            assert pcm == a[segment['first'] * 1024:segment['last'] * 1024]
        found.append(segments)
    return found


assert len(run(bytes(32768) + speech)[0]) == 1
assert run(bytes(32768) + quiet)[0], 'quiet speech was lost'
# Two people talking at once: each has the segment they have alone.
alone = [run(a)[0] for a in (bytes(32768) + speech, bytes(65536) + speech)]
both = run(bytes(32768) + speech, bytes(65536) + speech)
assert [[(s['first'], s['last']) for s in own] for own in both] == [
    [(s['first'], s['last']) for s in own] for own in alone]
# Speech without a pause for 40 s is cut into consecutive segments, never dropped.
talk = subprocess.check_output(['ffmpeg', '-loglevel', 'error', '-f', 's16le', '-ar', '16000', '-ac', '1',
                                '-i', '-', '-af', 'silenceremove=stop_periods=-1:stop_duration=0.1:stop_threshold=-40dB',
                                '-f', 's16le', '-'], input=raw * 24)
long, = run(bytes(32768) + talk)
assert len(talk) > 1280000 and len(long) > 2
assert all(a['last'] == b['first'] for a, b in zip(long, long[1:]))
print(f'OK: {len(long)} segments of continuous speech')
