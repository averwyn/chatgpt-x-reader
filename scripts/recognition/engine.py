"""Private JSON-lines subprocess. Accept only bytes, never network URLs or paths."""
import base64
from functools import lru_cache
import io
import json
import os
import sys

from setup_model import MODEL

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
THREADS = min(4, os.cpu_count() or 1)


@lru_cache(maxsize=1)
def ocr_model():
    from rapidocr_onnxruntime import RapidOCR
    return RapidOCR(intra_op_num_threads=THREADS, inter_op_num_threads=1)


def read_text(raw):
    from PIL import Image, ImageOps
    import numpy as np
    with Image.open(io.BytesIO(raw), formats=["JPEG", "PNG", "WEBP"]) as image:
        if image.width * image.height > 12_000_000 or getattr(image, "n_frames", 1) != 1:
            raise ValueError("Unsupported image")
        image = ImageOps.exif_transpose(image).convert("RGBA")
        canvas = Image.new("RGB", image.size, "white")
        canvas.paste(image, mask=image.getchannel("A"))
    results, _ = ocr_model()(np.asarray(canvas)[:, :, ::-1].copy())
    lines = []
    for points, text, score in (results or [])[:600]:
        if not text.strip():
            continue
        xs, ys = zip(*points)
        left, right, middle = min(xs), max(xs), (min(ys) + max(ys)) / 2
        height = max(1, max(ys) - min(ys))
        # Merge adjacent tokens separated by spaces on the same baseline.
        # A wide gutter is more likely to separate different columns.
        if (lines and abs(middle - prev_y) < .42 * min(prev_h, height)
                and -.25 * height <= left - prev_x <= 1.25 * height):
            lines[-1]["text"] += " " + text.strip()
            lines[-1]["confidence"] = min(lines[-1]["confidence"], round(float(score), 3))
        else:
            lines.append({"text": text.strip(), "confidence": round(float(score), 3)})
        prev_y, prev_h, prev_x = middle, height, right
    return {"model": "rapidocr", "lines": lines, "truncated": len(results or []) > 600}


@lru_cache(maxsize=1)
def speech_model():
    from faster_whisper import WhisperModel
    return WhisperModel(str(MODEL), device="cpu", compute_type="int8", cpu_threads=THREADS,
                        num_workers=1, local_files_only=True)


def transcribe(raw, language):
    import av
    import numpy as np
    rate = 16000
    # Force the MP4 demuxer, decode the audio stream only, and keep input
    # in memory. Do not let the demuxer open external files or protocols.
    with av.open(io.BytesIO(raw), format="mp4", options={
            "enable_drefs": "0", "use_absolute_path": "0", "protocol_whitelist": "pipe"}) as media:
        if not media.streams.audio:
            return {"model": "whisper-base", "cues": [], "duration_ms": 0, "no_audio": True}
        converter = av.AudioResampler(format="s16", layout="mono", rate=rate)
        samples, count = [], 0
        for frame in media.decode(audio=0):
            for mono in converter.resample(frame):
                count += mono.samples
                if count > 91 * rate:
                    raise ValueError("Audio too long")
                samples.append(mono.to_ndarray().reshape(-1))
        samples.extend(f.to_ndarray().reshape(-1) for f in converter.resample(None))
    if not samples:
        raise ValueError("Empty stream")
    pcm = np.concatenate(samples).astype(np.float32) / 32768
    result = {"model": "whisper-base", "duration_ms": round(1000 * len(pcm) / rate), "cues": []}
    if float(np.max(np.abs(pcm))) < .001:
        return result
    segments, info = speech_model().transcribe(
        pcm, language=language, task="transcribe", beam_size=3, condition_on_previous_text=False,
        vad_filter=True, vad_parameters={"min_silence_duration_ms": 450})
    for segment in segments:
        text = segment.text.strip()
        if not text or segment.no_speech_prob > .7 and segment.avg_logprob < -.9:
            continue
        result["cues"].append({"start_ms": round(segment.start * 1000),
                               "end_ms": round(segment.end * 1000), "text": text})
    if result["cues"]:
        result["language"] = info.language
    return result


def process(job):
    raw = base64.b64decode(job["data"], validate=True)
    if job["task"] == "ocr" and len(raw) <= 1536 * 1024:
        return read_text(raw)
    if job["task"] == "asr" and len(raw) <= 8 * 1024 * 1024:
        return transcribe(raw, job.get("language") or None)
    raise ValueError("Invalid task or size")


if __name__ == "__main__":
    for line in sys.stdin.buffer:
        try:
            output = process(json.loads(line))
        except Exception as error:
            # No post content, URLs or raw media in logs or error messages.
            output = {"error": type(error).__name__}
        print(json.dumps(output, ensure_ascii=True, allow_nan=False), flush=True)
