"""Private single-speaker worker. stdin: 16 kHz mono s16le; stdout: JSONL."""
import asyncio
import base64
import json
import sys
from collections import deque

from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams, VADState
from pipecat.frames.frames import InputAudioRawFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.runner import PipelineRunner
from pipecat.pipeline.task import PipelineTask
from pipecat.processors.frame_processor import FrameProcessor


def emit(event, **fields):
    print(json.dumps(dict(type=event, **fields)), flush=True)


STOP_FRAMES = 36
# Silero can release before an unvoiced final consonant (notably /f/ in off).
# Keep 192 ms of the already buffered debounce; no extra wait for commands.
TRIM_FRAMES = STOP_FRAMES - 6


class Segmenter(FrameProcessor):
    def __init__(self):
        super().__init__()
        self.vad = SileroVADAnalyzer(params=VADParams(start_secs=0.096, stop_secs=STOP_FRAMES * 0.032))
        self.vad.set_sample_rate(16000)
        # Preserve short initial consonants across Silero onset latency. Include
        # all 384 ms in the reported interval for group attribution too.
        self.lead = deque(maxlen=12)
        self.turn = None
        self.index = 0
        self.consumed = asyncio.Event()

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if not isinstance(frame, InputAudioRawFrame):
            await self.push_frame(frame, direction)
            return
        self.index += 1
        state = await self.vad.analyze_audio(frame.audio)
        if self.turn is None:
            self.lead.append(frame.audio)
            if state == VADState.SPEAKING:
                emit('start')
                self.turn = list(self.lead)
                self.lead.clear()
        else:
            # Reject overlong turns whole rather than treating a suffix as a command.
            if len(self.turn) <= 625:
                self.turn.append(frame.audio)
            if state == VADState.QUIET:
                if len(self.turn) <= 625:
                    # Use the same trailing frames for recognition, attribution and coverage.
                    emit('turn', first=self.index-len(self.turn), last=self.index-TRIM_FRAMES,
                         pcm=base64.b64encode(b''.join(self.turn[:-TRIM_FRAMES])).decode('ascii'))
                else:
                    emit('discard')
                self.turn = None
        self.consumed.set()


async def main():
    processor = Segmenter()
    task = PipelineTask(Pipeline([processor]), idle_timeout_secs=None)
    runner = PipelineRunner(handle_sigint=False)
    async with asyncio.TaskGroup() as group:
        group.create_task(runner.run(task))
        emit('ready')
        while True:
            audio = await asyncio.to_thread(sys.stdin.buffer.read, 1024)
            if len(audio) < 1024:
                break
            processor.consumed.clear()
            await task.queue_frame(InputAudioRawFrame(audio, 16000, 1))
            await asyncio.wait_for(processor.consumed.wait(), timeout=5)
        await task.stop_when_done()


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
