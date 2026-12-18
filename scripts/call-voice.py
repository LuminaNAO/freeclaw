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


class Segmenter(FrameProcessor):
    def __init__(self):
        super().__init__()
        self.vad = SileroVADAnalyzer(params=VADParams(start_secs=0.096, stop_secs=0.448))
        self.vad.set_sample_rate(16000)
        self.lead = deque(maxlen=3)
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
                    # Exclude the VAD stop debounce from both STT and attribution.
                    emit('turn', first=self.index-len(self.turn), last=self.index-14,
                         pcm=base64.b64encode(b''.join(self.turn[:-14])).decode('ascii'))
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


if __name__ == '__main__':
    asyncio.run(main())
