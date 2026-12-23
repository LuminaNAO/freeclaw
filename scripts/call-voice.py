"""Private listening worker. stdin: 16 kHz mono s16le; stdout: JSONL."""
import asyncio
import base64
import json
import os
import sys
from collections import deque

# Smart Turn's features otherwise spin one BLAS thread per core at every turn end. Under a CPU quota that
# freezes the whole user, audio server included, and the live capture never catches up again.
os.environ['OPENBLAS_NUM_THREADS'] = '1'


def emit(event, **fields):
    print(json.dumps(dict(type=event, **fields)), flush=True)


FRAME = 1024  # 32 ms
MAX_FRAMES = 468  # 15 s, well inside the recogniser's 30 s window
PEEK_EVERY = 4  # 128 ms
PEEK_FRAMES = 94  # the last 3 s are enough for a spoken command


async def main():
    from pipecat.audio.turn.base_turn_analyzer import EndOfTurnState
    from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
    from pipecat.audio.vad.silero import SileroVADAnalyzer
    from pipecat.audio.vad.vad_analyzer import VADParams, VADState

    # The default volume cutoff (0.6) and confidence (0.7) lose a quiet or detached last word.
    vad = SileroVADAnalyzer(params=VADParams(confidence=0.3, start_secs=0.096, stop_secs=0.8, min_volume=0))
    vad.set_sample_rate(16000)
    # Smart Turn v3.2 ends a turn; 3 s of silence (Pipecat's default) always does.
    turn = LocalSmartTurnAnalyzerV3()
    turn.set_sample_rate(16000)
    lead = deque(maxlen=12)  # short initial consonants precede the detected onset
    segment = None
    index = 0
    emit('ready')

    def send(frames, last):
        emit('segment', first=last - len(frames), last=last,
             pcm=base64.b64encode(b''.join(frames)).decode('ascii'))

    while len(audio := await asyncio.to_thread(sys.stdin.buffer.read, FRAME)) == FRAME:
        index += 1
        state = await vad.analyze_audio(audio)
        ended = turn.append_audio(audio, state == VADState.SPEAKING)
        if segment is None:
            lead.append(audio)
            if state == VADState.SPEAKING:
                segment = list(lead)
                lead.clear()
        else:
            segment.append(audio)
            if state == VADState.QUIET:
                # Keep the trailing pause: a last word too quiet for Silero is in it.
                send(segment, index)
                lead.extend(segment)  # a word that begins as the pause ends stays whole
                segment = None
                ended, _ = await turn.analyze_end_of_turn()
            elif len(segment) < MAX_FRAMES:
                if len(segment) % PEEK_EVERY == 0:
                    recent = segment[-PEEK_FRAMES:]
                    emit('peek', start=index - len(segment), first=index - len(recent), last=index,
                         pcm=base64.b64encode(b''.join(recent)).decode('ascii'))
            else:
                # Cut long speech at the quietest frame of its last 3 s; lose nothing.
                cut = min(range(MAX_FRAMES - 94, MAX_FRAMES), key=lambda i: level(segment[i]))
                send(segment[:cut], index - MAX_FRAMES + cut)
                segment = segment[cut:]
        if ended == EndOfTurnState.COMPLETE:
            emit('end')


def level(audio):
    return sum(sample * sample for sample in memoryview(audio).cast('h'))


# Independent inference for each uncovered span. No volume gate: a quiet
# syllable can be speech even when louder background hiss is not.
def recover():
    import struct
    import numpy as np
    from importlib.resources import files
    from pipecat.audio.vad.silero import SileroOnnxModel

    model = SileroOnnxModel(str(files('pipecat.audio.vad.data') / 'silero_vad.onnx'))
    stream = sys.stdin.buffer
    while header := stream.read(4):
        size, = struct.unpack('<I', header)
        if not 0 < size <= 5760000 or size % 2:
            raise ValueError('invalid PCM')
        samples = np.frombuffer(stream.read(size), dtype='<i2').astype(np.float32)
        # The private recorder and the agent prefix tee both use 48 kHz mono.
        samples = samples[:len(samples) // 3 * 3].reshape(-1, 3).mean(axis=1)
        samples -= samples.mean() if samples.size else 0
        samples *= 0.7 / max(1, np.abs(samples).max(initial=0))
        samples = np.pad(samples, (512, 1024 - len(samples) % 512))
        model.reset_states()
        consecutive = 0
        for frame in samples.reshape(-1, 512):
            confidence = model(frame, 16000).item()
            consecutive = consecutive + 1 if confidence >= 0.65 else 0
            if consecutive >= 4:
                break
        print('1' if consecutive >= 4 else '0', flush=True)


if __name__ == '__main__':
    if sys.argv[1:] == ['--recover']:
        recover()
    else:
        asyncio.run(main())
