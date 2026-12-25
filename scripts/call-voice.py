"""Private listening worker. stdin: records of a stream id (uint32le) and 32 ms of its audio, 16 kHz mono s16le;
stdout: JSONL."""
import asyncio
import base64
import json
import os
import sys
from collections import deque

# Smart Turn's features otherwise spin one BLAS thread per core at every turn end. Under a CPU quota that
# stalls the whole user, audio server included, and the call loses that audio.
os.environ['OPENBLAS_NUM_THREADS'] = '1'


def emit(event, **fields):
    print(json.dumps(dict(type=event, **fields)), flush=True)


FRAME = 1024  # 32 ms
MAX_FRAMES = 468  # 15 s, well inside the recogniser's 30 s window
PEEK_EVERY = 4  # 128 ms
PEEK_FRAMES = 94  # the last 3 s are enough for a spoken command
QUIET_FRAMES = 63  # 2 s of quiet before asking whether the turn has ended


async def main():
    from pipecat.audio.turn.base_turn_analyzer import EndOfTurnState
    from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
    from pipecat.audio.vad.silero import SileroVADAnalyzer
    from pipecat.audio.vad.vad_analyzer import VADParams, VADState

    async def listen(stream, frames):
        """Segments and turns of one speaker's audio; nothing here is shared with another stream."""
        # The default volume cutoff (0.6) and confidence (0.7) lose a quiet or detached last word.
        vad = SileroVADAnalyzer(params=VADParams(confidence=0.3, start_secs=0.096, stop_secs=0.8, min_volume=0))
        vad.set_sample_rate(16000)
        # After 2 s of quiet Smart Turn v3.2 may end a turn; 3 s of silence (Pipecat's default) always does.
        turn = LocalSmartTurnAnalyzerV3()
        turn.set_sample_rate(16000)
        lead = deque(maxlen=12)  # short initial consonants precede the detected onset
        segment = None
        index = 0
        quiet = 0
        unchecked = False  # speech that Smart Turn has not judged yet

        def send(kind, frames, last, **fields):
            emit(kind, stream=stream, first=last - len(frames), last=last,
                 pcm=base64.b64encode(b''.join(frames)).decode('ascii'), **fields)

        while audio := await frames.get():
            index += 1
            state = await vad.analyze_audio(audio)
            ended = turn.append_audio(audio, state == VADState.SPEAKING)
            quiet = 0 if state == VADState.SPEAKING else quiet + 1
            unchecked = unchecked or not quiet
            if segment is None:
                lead.append(audio)
                if state == VADState.SPEAKING:
                    segment = list(lead)
                    lead.clear()
            else:
                segment.append(audio)
                if state == VADState.QUIET:
                    # Keep the trailing pause: a last word too quiet for Silero is in it.
                    send('segment', segment, index)
                    lead.extend(segment)  # a word that begins as the pause ends stays whole
                    segment = None
                elif len(segment) < MAX_FRAMES:
                    if len(segment) % PEEK_EVERY == 0:
                        send('peek', segment[-PEEK_FRAMES:], index, start=index - len(segment))
                else:
                    # Cut long speech at the quietest frame of its last 3 s; lose nothing.
                    cut = min(range(MAX_FRAMES - 94, MAX_FRAMES), key=lambda i: level(segment[i]))
                    send('segment', segment[:cut], index - MAX_FRAMES + cut)
                    segment = segment[cut:]
            # Not while a word may be beginning (STARTING): it continues the turn.
            if unchecked and quiet >= QUIET_FRAMES and state == VADState.QUIET:
                unchecked = False
                ended, _ = await turn.analyze_end_of_turn()
            if ended == EndOfTurnState.COMPLETE:
                emit('end', stream=stream)

    streams = {}
    emit('ready')
    async with asyncio.TaskGroup() as speakers:
        while len(record := await asyncio.to_thread(sys.stdin.buffer.read, 4 + FRAME)) == 4 + FRAME:
            stream = int.from_bytes(record[:4], 'little')
            if stream not in streams:
                streams[stream] = asyncio.Queue()
                speakers.create_task(listen(stream, streams[stream]))
            streams[stream].put_nowait(record[4:])
        for frames in streams.values():
            frames.put_nowait(None)


def level(audio):
    return sum(sample * sample for sample in memoryview(audio).cast('h'))


# Independent inference for each uncovered span. No volume gate: a quiet
# syllable can be speech even when louder background hiss is not.
def recover(rate):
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
        step = rate // 16000
        samples = samples[:len(samples) // step * step].reshape(-1, step).mean(axis=1)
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
    if sys.argv[1:2] == ['--recover']:
        recover(int(sys.argv[2]))
    else:
        asyncio.run(main())
