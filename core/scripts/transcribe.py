"""Transcribe voice messages locally with Qwen3-ASR (mlx).

Usage: transcribe.py FILE [FILE ...]
Accepts Ogg/Opus (Feishu voice, often saved as .bin), WAV, FLAC, and Tencent SILK v3 (via optional `pilk`).
Prints one line per file: <path>\t<seconds>\t<text>
"""
import os
import re
import sys
import tempfile
import warnings
import wave

warnings.filterwarnings("ignore")

MODEL = os.environ.get("KIN_ASR_MODEL", "mlx-community/Qwen3-ASR-1.7B-8bit")
SILK_MAGIC = (b"#!SILK_V3", b"\x02#!SILK_V3")
SILK_SAMPLE_RATE = 24000


def is_silk_v3(path: str) -> bool:
    """Detect Tencent/WeChat SILK v3 header (`#!SILK_V3` or `\\x02#!SILK_V3`)."""
    with open(path, "rb") as fh:
        header = fh.read(16)
    return any(header.startswith(magic) for magic in SILK_MAGIC)


def decode_silk_to_wav(path: str, sample_rate: int = SILK_SAMPLE_RATE) -> str:
    """Decode a Tencent SILK v3 file to a temporary 16-bit mono WAV file using `pilk`."""
    try:
        import pilk
    except ImportError as exc:
        raise RuntimeError(
            "SILK v3 audio detected (#!SILK_V3), but optional 'pilk' decoder is not installed; install pilk to transcribe WeChat SILK voice messages"
        ) from exc
    pcm_path = None
    wav_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".pcm", delete=False) as pcm_tmp:
            pcm_path = pcm_tmp.name
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as wav_tmp:
            wav_path = wav_tmp.name
        pilk.decode(path, pcm_path, pcm_rate=sample_rate)
        with open(pcm_path, "rb") as pcm_in, wave.open(wav_path, "wb") as wav_out:
            wav_out.setnchannels(1)
            wav_out.setsampwidth(2)
            wav_out.setframerate(sample_rate)
            wav_out.writeframes(pcm_in.read())
        return wav_path
    except Exception:
        if wav_path:
            try:
                os.unlink(wav_path)
            except FileNotFoundError:
                pass
        raise
    finally:
        if pcm_path:
            try:
                os.unlink(pcm_path)
            except FileNotFoundError:
                pass


def prepare_wav(path: str) -> tuple[str, float]:
    """Convert an input audio file (including Tencent SILK v3) into a temp WAV file and return `(wav_path, duration_seconds)`."""
    if is_silk_v3(path):
        wav = decode_silk_to_wav(path)
        with wave.open(wav, "rb") as w:
            duration = w.getnframes() / float(w.getframerate() or SILK_SAMPLE_RATE)
        return wav, duration
    import soundfile as sf

    audio, sr = sf.read(path, dtype="float32")
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as t:
        wav = t.name
    sf.write(wav, audio, sr)
    return wav, len(audio) / float(sr)


def main(paths):
    if not paths:
        print(__doc__)
        return 2
    from mlx_audio.stt.utils import load_model

    model = load_model(MODEL)
    rc = 0
    for p in paths:
        wav = None
        try:
            wav, duration = prepare_wav(p)
            r = model.generate(wav)
            text = re.sub(r"[\r\n\t]+", " ", getattr(r, "text", str(r))).strip()
            if not text:
                raise ValueError("empty transcription")
            print(f"{p}\t{duration:.1f}\t{text}", flush=True)
        except Exception as e:
            rc = 1
            print(f"{p}\tERR\t{e!r}", flush=True)
        finally:
            if wav:
                try:
                    os.unlink(wav)
                except FileNotFoundError:
                    pass
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
