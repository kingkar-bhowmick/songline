"""Optional Apple Silicon worker. Import third-party packages only for a job."""
import gc
import json
import signal
import sys
import tempfile
import traceback
from pathlib import Path

MODEL = "UVR-MDX-NET-Inst_HQ_3.onnx"
LEAD_MODEL = "UVR_MDXNET_KARA_2.onnx"


def progress(folder, message):
    pending = folder / "stage.next"
    pending.write_text(message, encoding="utf-8")
    pending.replace(folder / "stage")


def analyze(vocal, folder):
    import librosa
    import numpy as np

    rate, hop, window = 16000, 256, 2048
    data, _ = librosa.load(vocal, sr=rate)
    duration = len(data) / rate
    threshold = max(0.0015, float(np.quantile(np.abs(data), 0.95)) * 0.035)
    contour = []
    pitches = []
    loud = 0
    frame_count = (len(data) + hop - 1) // hop
    for start in range(0, frame_count, 1000):
        end = min(start + 1000, frame_count)
        left = max(0, start - 24)
        f0, voiced, confidence = librosa.pyin(
            data[left * hop:(end + 24) * hop], sr=rate, fmin=45, fmax=1300,
            frame_length=window, hop_length=hop, resolution=0.1,
        )
        for index in range(start, end):
            samples = data[index * hop:(index + 1) * hop]
            audible = float(np.sqrt(np.mean(samples ** 2))) >= threshold
            loud += audible
            local = index - left
            midi = None
            if audible and voiced[local] and confidence[local] >= 0.7 and np.isfinite(f0[local]):
                midi = float(librosa.hz_to_midi(f0[local]))
                contour.append({"t": index * hop / rate, "midi": midi, "confidence": float(confidence[local])})
            pitches.append(midi)
        progress(folder, f"Analyzing vocal pitch… {end * 100 // frame_count}%")

    # Correct short octave excursions only when the two sides agree.
    for index, value in enumerate(pitches):
        if value is None:
            continue
        for width in range(1, 4):
            if index == 0 or index + width >= len(pitches):
                break
            before, after = pitches[index - 1], pitches[index + width]
            if before is None or after is None or abs(before - after) > 0.8:
                continue
            shift = 12 * round((before - value) / 12)
            if abs(shift) != 12:
                continue
            run = pitches[index:index + width]
            if all(p is not None and abs(p + shift - before) < 1.0 for p in run):
                pitches[index:index + width] = [p + shift for p in run]
                break

    notes = []
    first = 0
    while first < len(pitches):
        pitch = pitches[first]
        if pitch is None:
            first += 1
            continue
        neighborhood = [p for p in pitches[first:first + 5] if p is not None and abs(p-pitch) < 1.5]
        midi = round(float(np.median(neighborhood)))
        last = first + 1
        while last < len(pitches) and pitches[last] is not None and abs(pitches[last] - midi) < 0.9:
            last += 1
        if last - first >= 3:
            t = first * hop / rate
            notes.append({"t": t, "dur": min(duration, last * hop / rate) - t, "midi": midi})
        first = last
    return {"notes": notes, "contour": contour, "duration": duration,
            "lowConfidence": not notes or len(contour) < loud * 0.6}


def run(source):
    folder = source.parent
    try:
        from mlx_audio_separator import Separator
        import onnx  # noqa: F401 — required by MLX for first-run MDX conversion
        import soundfile
    except ImportError as error:
        raise RuntimeError("Optional vocal dependencies are missing. Follow the README setup.") from error
    try:
        info = soundfile.info(source)
        if not 0 < info.duration <= 15 * 60:
            raise ValueError("Choose a recording between zero and 15 minutes long.")
    except soundfile.LibsndfileError as error:
        raise ValueError("Could not decode this MP3 or WAV.") from error

    class LocalSeparator(Separator):
        def download_file_if_not_exists(self, url, output_path):
            # The pinned release writes downloads directly to their destination.
            # Publish only complete files so cancelling first use is retryable.
            target = Path(output_path)
            if target.is_file():
                return
            with tempfile.TemporaryDirectory(dir=target.parent) as temp:
                pending = Path(temp) / target.name
                super().download_file_if_not_exists(url, str(pending))
                pending.replace(target)

    # Keep these ONNX files in a Songline cache. The pinned release's
    # safetensors loader does not infer the full architecture of these models.
    model_dir = Path.home() / ".cache" / "songline" / "vocal-models"

    # The MLX MDX path expects two channels even for mono uploads.
    model_input = source
    if info.channels == 1:
        import numpy as np
        mono, rate = soundfile.read(source, dtype="float32", always_2d=True)
        model_input = folder / "stereo.wav"
        soundfile.write(model_input, np.repeat(mono, 2, axis=1), rate, subtype="PCM_24")
    elif info.channels != 2:
        raise ValueError("Choose a mono or stereo recording.")

    progress(folder, "Loading vocal separator (downloads weights on first use)…")
    separator = LocalSeparator(output_dir=str(folder), output_format="WAV", model_file_dir=str(model_dir))
    separator.load_model(MODEL)
    progress(folder, "Separating vocals and instrumental…")
    separator.separate(str(model_input), {"Vocals": "vocals", "Instrumental": "instrumental"})
    if model_input != source:
        model_input.unlink()
    if not all((folder / stem).is_file() for stem in ("vocals.wav", "instrumental.wav")):
        raise RuntimeError("The separator could not create stems from this recording.")
    separator = None
    gc.collect()

    vocal = folder / "vocals.wav"
    lead = False
    progress(folder, "Loading lead-vocal model (downloads weights on first use)…")
    try:
        separator = LocalSeparator(output_dir=str(folder), output_format="WAV", model_file_dir=str(model_dir),
                                   output_single_stem="Vocals")
        separator.load_model(LEAD_MODEL)
        progress(folder, "Separating lead from backing vocals…")
        separator.separate(str(vocal), {"Vocals": "lead"})
        (folder / "lead.wav").replace(vocal)
        lead = True
    except Exception:
        traceback.print_exc()
    separator = None
    gc.collect()

    progress(folder, "Analyzing vocal pitch…")
    result = analyze(vocal, folder)
    result["lead"] = lead
    (folder / "pitch.json").write_text(json.dumps(result), encoding="utf-8")
    source.unlink()


def cancel(_signal, _frame):
    raise SystemExit(1)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, cancel)
    source = Path(sys.argv[1])
    try:
        run(source)
    except Exception as error:
        traceback.print_exc()
        message = (str(error) if isinstance(error, (ValueError, RuntimeError, ImportError))
                   else "Vocal extraction failed. Check the audio file, model download and optional setup.")
        (source.parent / "error").write_text(message, encoding="utf-8")
        source.unlink(missing_ok=True)
        sys.exit(1)
