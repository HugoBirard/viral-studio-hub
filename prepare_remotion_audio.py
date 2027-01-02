"""
Prépare la piste audio + timestamps mot à mot pour Remotion 60 fps :
- Voix IA française expressive locale (Chatterbox Multilingual sur RTX 5060) + clonage auto si assets/voice_ref.wav existe
- Synchro exacte mot par mot via Faster-Whisper
- Habillage sonore minimaliste & soyeux (accords lo-fi Rhodes chauds + pops & whooshes UI doux, 100 % libres de droits)
- Génère public/audio/episode_master.wav + src/data/current_episode.json prêts pour `npx remotion render`
"""

from __future__ import annotations

import json
import math
import re
import subprocess
import sys
import wave
from pathlib import Path
from typing import Any

import imageio_ffmpeg
import librosa
import numpy as np
import soundfile as sf


REMOTION_DIR = Path(__file__).resolve().parent
_LOCAL_REF = REMOTION_DIR / "assets" / "voice_ref.wav"
_SIBLING_REF = REMOTION_DIR.parent / "studio-video-ia" / "assets" / "voice_ref.wav"
VOICE_REF = _LOCAL_REF if _LOCAL_REF.exists() else _SIBLING_REF
BEAT_PAUSE = 0.09
END_PAD = 0.55
SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")


def _validate_safe_id(value: Any, label: str = "id") -> str:
    s = str(value or "")
    if not SAFE_ID_RE.fullmatch(s):
        raise ValueError(f"Invalid {label}: {s!r}")
    return s


def _ensure_within(path: Path, base: Path) -> Path:
    resolved = path.resolve()
    base_resolved = base.resolve()
    if not resolved.is_relative_to(base_resolved):
        raise ValueError(f"Path escapes working directory: {path}")
    return resolved


def run_ffmpeg(args: list[str], cwd: Path | None = None) -> None:
    cmd = [imageio_ffmpeg.get_ffmpeg_exe(), "-y", *args]
    res = subprocess.run(
        cmd,
        cwd=str(cwd) if cwd is not None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if res.returncode != 0:
        raise RuntimeError(f"FFmpeg failed:\n{res.stderr[-1500:]}")


def get_dur(p: Path) -> float:
    if p.suffix.lower() == ".wav":
        try:
            with wave.open(str(p), "rb") as wf:
                fr = wf.getframerate()
                if fr > 0:
                    return wf.getnframes() / float(fr)
        except Exception:
            pass
    try:
        info = sf.info(str(p))
        if info.samplerate > 0:
            return info.frames / float(info.samplerate)
    except Exception:
        pass
    cmd = [imageio_ffmpeg.get_ffmpeg_exe(), "-i", str(p), "-f", "null", "-"]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")
    m = re.findall(r"time=(\d+):(\d+):(\d+\.\d+)", res.stderr)
    if m:
        h, mi, s = m[-1]
        return int(h) * 3600 + int(mi) * 60 + float(s)
    m2 = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.\d+)", res.stderr)
    if m2:
        h, mi, s = m2.groups()
        return int(h) * 3600 + int(mi) * 60 + float(s)
    return 1.0


def tts_fix(text: str) -> str:
    out = text.replace("American Airlines", "Américanne Airlaïnze")
    out = out.replace("Steven Rothstein", "Stivène Rotchtaïne")
    out = out.replace("Steven", "Stivène")
    out = out.replace("Chicago", "Chikago")
    out = out.replace("miles", "maïlze")
    return out


def split_phrases(text: str) -> list[str]:
    parts = [p.strip() for p in re.split(r"(?<=[.!?])\s+", text.strip()) if p.strip()]
    merged: list[str] = []
    for p in parts:
        if merged and (len(p.split()) < 7 or len(merged[-1].split()) < 7) and (len(merged[-1].split()) + len(p.split()) <= 20):
            merged[-1] = merged[-1] + " " + p
        else:
            merged.append(p)
    return merged or [text.strip()]


def phrase_params(phrase: str) -> tuple[float, float, float]:
    p = phrase.strip()
    if p.endswith("!"):
        return 0.64, 0.50, 1.08
    if p.endswith("?"):
        return 0.60, 0.50, 1.07
    return 0.52, 0.54, 1.06


def generate_minimal_ui_bed(out_wav: Path, total_duration: float, scene_starts: list[float], sr: int = 44100) -> None:
    """
    Generate a clean, warm lo-fi electric piano (Rhodes-like) ambient progression
    + silky Apple/Motion-Design UI pop & soft whoosh transitions. 100% royalty-free.
    """
    n = int(math.ceil(total_duration * sr))
    audio = np.zeros(n, dtype=np.float64)
    rng = np.random.default_rng(2026)

    # Warm major-7th lo-fi chord progression (Fmaj7 -> Em7 -> Dm7 -> Cmaj7), 2.5s per chord
    chords = [
        [174.61, 220.00, 261.63, 329.63],  # Fmaj7
        [164.81, 196.00, 246.94, 293.66],  # Em7
        [146.83, 174.61, 220.00, 261.63],  # Dm7
        [130.81, 164.81, 196.00, 246.94],  # Cmaj7
    ]
    chord_dur = 2.6
    n_chords = int(total_duration / chord_dur) + 1
    for ci in range(n_chords):
        st = int(ci * chord_dur * sr)
        L = min(int((chord_dur + 0.35) * sr), n - st)
        if L <= 0:
            break
        u = np.linspace(0.0, L / sr, L, endpoint=False)
        env = np.minimum(u / 0.04, 1.0) * np.exp(-u * 1.15)
        sig = np.zeros(L, dtype=np.float64)
        for f0 in chords[ci % len(chords)]:
            # Warm Rhodes bell + fundamental
            sig += 0.11 * np.sin(2 * np.pi * f0 * u) + 0.03 * np.sin(2 * np.pi * 2 * f0 * u) * np.exp(-u * 3.0)
        audio[st : st + L] += sig * env * 0.55

    # Add silky UI "pop" + gentle air whoosh at every scene switch
    for sc_t in scene_starts:
        if sc_t <= 0.05:
            continue
        # Soft tactile UI pop (220Hz -> 540Hz quick sine chirp, 65ms)
        pos = max(0, int((sc_t - 0.02) * sr))
        L = min(int(0.075 * sr), n - pos)
        if L > 10:
            u = np.linspace(0.0, 1.0, L)
            freq = 240.0 + 380.0 * (u ** 0.7)
            ph = 2 * np.pi * np.cumsum(freq) / sr
            pop = 0.24 * np.sin(ph) * (np.sin(np.pi * u) ** 1.4)
            audio[pos : pos + L] += pop

        # Silky filtered air whoosh (180ms)
        wpos = max(0, int((sc_t - 0.11) * sr))
        wL = min(int(0.22 * sr), n - wpos)
        if wL > 40:
            u = np.linspace(0.0, 1.0, wL)
            noise = rng.normal(0.0, 1.0, wL)
            smooth = np.convolve(noise, np.ones(35) / 35.0, mode="same")
            audio[wpos : wpos + wL] += 0.15 * smooth * (np.sin(np.pi * u) ** 2)

        # Crisp tactile UI slice/click transient (22ms) for snappy Reel pacing
        cpos = max(0, int(sc_t * sr))
        cL = min(int(0.022 * sr), n - cpos)
        if cL > 10:
            u = np.linspace(0.0, 1.0, cL)
            click = 0.18 * np.sin(2 * np.pi * (1600.0 - 900.0 * u) * u * 0.022) * np.exp(-u * 6.0)
            audio[cpos : cpos + cL] += click

    # Warm harmonic payoff chime on the final scene reveal
    if len(scene_starts) >= 2:
        fpos = max(0, int(scene_starts[-1] * sr))
        fL = min(int(0.55 * sr), n - fpos)
        if fL > 50:
            u = np.linspace(0.0, fL / sr, fL, endpoint=False)
            chime = (0.14 * np.sin(2 * np.pi * 523.25 * u) + 0.10 * np.sin(2 * np.pi * 659.25 * u) + 0.09 * np.sin(2 * np.pi * 783.99 * u)) * np.exp(-u * 4.2)
            audio[fpos : fpos + fL] += chime

    # Fade in & out
    fi = min(int(0.6 * sr), n)
    fo = min(int(1.4 * sr), n)
    audio[:fi] *= np.linspace(0.0, 1.0, fi)
    audio[-fo:] *= np.linspace(1.0, 0.0, fo)

    audio = np.tanh(audio * 0.85) * 0.65
    pcm = (audio * 32767.0).astype(np.int16)
    with wave.open(str(out_wav), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def main(ep_json_path: Path) -> None:
    from faster_whisper import WhisperModel
    import voice_library

    ep = json.loads(ep_json_path.read_text(encoding="utf-8"))
    voice_id = _validate_safe_id(ep.get("voiceId") or "chatterbox_clone", "voiceId")
    voice_cfg = voice_library.get_voice(voice_id)
    engine = voice_cfg.get("engine", "chatterbox")

    work = (REMOTION_DIR / "_audio_build").resolve()
    work.mkdir(parents=True, exist_ok=True)
    pub_audio = REMOTION_DIR / "public" / "audio"
    pub_audio.mkdir(parents=True, exist_ok=True)
    data_dir = REMOTION_DIR / "src" / "data"
    data_dir.mkdir(parents=True, exist_ok=True)

    tts = None
    if engine == "chatterbox":
        import torch
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS

        device = "cuda" if torch.cuda.is_available() else "cpu"
        print(f"[1/4] Voix : {voice_cfg['name']} — Chargement Chatterbox ({device.upper()}) + Faster-Whisper...")
        tts = ChatterboxMultilingualTTS.from_pretrained(device=device)
    else:
        print(f"[1/4] Voix : {voice_cfg['name']} (Moteur rapide + DSP) — Chargement Faster-Whisper...")

    whisper = WhisperModel("small", device="cpu", compute_type="int8")

    ref_wav_str = voice_cfg.get("refWav") or (str(VOICE_REF) if (voice_cfg.get("useLegacyRef") and VOICE_REF.exists()) else None)
    banned = ("amara.org", "sous-titr", "soustitr", "merci d'avoir regardé")

    scene_wavs: list[Path] = []
    out_scenes: list[dict[str, Any]] = []
    all_words: list[dict[str, Any]] = []
    scene_starts: list[float] = []
    cursor = 0.0

    print(f"[2/4] Synthese vocale ({voice_cfg['name']}) pour {len(ep['scenes'])} scenes...")
    for i, sc in enumerate(ep["scenes"]):
        sid = _validate_safe_id(sc.get("id"), "scene.id")
        phrases = split_phrases(sc["text"])
        p_wavs: list[Path] = []
        sc_words: list[dict[str, Any]] = []
        local_c = 0.0

        for pi, ph in enumerate(phrases):
            pre_w = _ensure_within(work / f"{sid}_p{pi}_pre.wav", work)
            seg_w = _ensure_within(work / f"{sid}_p{pi}.wav", work)

            exp_n = max(2, len(ph.split()))
            spoken = tts_fix(ph) if engine == "chatterbox" else ph
            exag, cfg, tempo = phrase_params(ph)
            pw: list[dict[str, Any]] = []

            max_attempts = 3 if engine == "chatterbox" else 2
            for attempt in range(max_attempts):
                voice_library.synthesize_to_wav(
                    voice_id=voice_id,
                    text=spoken,
                    out_wav=pre_w,
                    tts_model=tts,
                    override_exag=exag if engine == "chatterbox" else None,
                    override_cfg=cfg if engine == "chatterbox" else None,
                    override_tempo=tempo if engine == "chatterbox" else None,
                    fallback_ref_wav=ref_wav_str,
                )
                if engine == "chatterbox" and i == 0 and pi == 0 and ref_wav_str is None:
                    ref_wav_str = str(pre_w)

                w16, _ = librosa.load(str(pre_w), sr=16000, mono=True)
                segs, _ = whisper.transcribe(
                    w16.astype(np.float32),
                    language="fr",
                    word_timestamps=True,
                    initial_prompt=ph,
                    beam_size=3,
                    vad_filter=(len(w16) > 16000 * 4.5),
                    condition_on_previous_text=False,
                )
                pw = []
                for s in segs:
                    if any(b in (s.text or "").lower() for b in banned):
                        continue
                    if s.words:
                        for w in s.words:
                            wt = w.word.strip()
                            if not wt or any(b in wt.lower() for b in banned):
                                continue
                            if pw and (float(w.start) - pw[-1]["end"] > 1.3):
                                break
                            pw.append({"text": wt, "start": float(w.start), "end": max(float(w.end), float(w.start) + 0.06)})

                if engine != "chatterbox" or max(1, int(exp_n * 0.65)) <= len(pw) <= int(exp_n * 1.40) + 4:
                    break
                print(f"      (retry {sid}_p{pi} #{attempt + 2}: {len(pw)}/{exp_n} mots)")

            is_last = pi == len(phrases) - 1
            pad_s = (END_PAD if i == len(ep["scenes"]) - 1 else BEAT_PAUSE) if is_last else 0.03
            if pw:
                cut_e = pw[-1]["end"] + 0.10
                run_ffmpeg(
                    [
                        "-i",
                        str(pre_w),
                        "-t",
                        f"{cut_e:.3f}",
                        "-af",
                        f"afade=t=out:st={max(0.0, cut_e - 0.03):.3f}:d=0.03,apad=pad_dur={pad_s}",
                        "-ar",
                        "44100",
                        "-ac",
                        "1",
                        str(seg_w),
                    ]
                )
            else:
                run_ffmpeg(["-i", str(pre_w), "-af", f"apad=pad_dur={pad_s}", "-ar", "44100", "-ac", "1", str(seg_w)])

            sdur = get_dur(seg_w)
            if not pw:
                toks = ph.split()
                step = max(0.10, (sdur - pad_s) / max(1, len(toks)))
                pw = [{"text": tok, "start": j * step, "end": (j + 1) * step} for j, tok in enumerate(toks)]

            for w in pw:
                sc_words.append({"text": w["text"], "start": local_c + w["start"], "end": local_c + w["end"]})
            p_wavs.append(seg_w)
            local_c += sdur

        sc_wav = _ensure_within(work / f"{sid}.wav", work)
        if len(p_wavs) == 1:
            sc_wav.write_bytes(p_wavs[0].read_bytes())
        else:
            pl = _ensure_within(work / f"{sid}_list.txt", work)
            pl.write_text("\n".join(f"file '{p.name}'" for p in p_wavs), encoding="utf-8")
            run_ffmpeg(["-f", "concat", "-i", pl.name, "-c:a", "pcm_s16le", sc_wav.name], cwd=work)

        sc_dur = get_dur(sc_wav)
        t0, t1 = cursor, cursor + sc_dur
        scene_starts.append(t0)
        for w in sc_words:
            all_words.append({"text": w["text"], "start": round(t0 + w["start"], 3), "end": round(t0 + w["end"], 3)})

        out_scenes.append(
            {
                "id": sid,
                "start": round(t0, 3),
                "end": round(t1, 3),
                "mood": sc.get("mood", "neutral"),
                "headline": sc.get("headline", ""),
                "visual": sc["visual"],
            }
        )
        scene_wavs.append(sc_wav)
        cursor = t1
        print(f"    - {sid}: {sc_dur:.2f}s ({len(sc_words)} mots)")

    # Libère la VRAM CUDA après la synthèse vocale avant le mixage/rendu
    if tts is not None:
        tts = None
        try:
            import torch

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass

    print(f"[3/4] Mixage voix propre + bande-son lo-fi minimaliste + UI SFX ({cursor:.2f}s)...")
    v_list = _ensure_within(work / "all_voice.txt", work)
    v_list.write_text("\n".join(f"file '{w.name}'" for w in scene_wavs), encoding="utf-8")
    voice_raw = _ensure_within(work / "voice_raw.wav", work)
    run_ffmpeg(["-f", "concat", "-i", v_list.name, "-c:a", "pcm_s16le", voice_raw.name], cwd=work)

    bed_wav = _ensure_within(work / "ui_bed.wav", work)
    generate_minimal_ui_bed(bed_wav, cursor, scene_starts)

    # Extract real musical beat timestamps with librosa (for 60fps beat-synced motion pulses)
    beat_times: list[float] = []
    bpm_val = 120.0
    try:
        bed_y, bed_sr = librosa.load(str(bed_wav), sr=22050, mono=True)
        tempo_est, beats_arr = librosa.beat.beat_track(y=bed_y, sr=bed_sr, units="time", start_bpm=118.0)
        bpm_val = float(np.atleast_1d(tempo_est)[0]) if tempo_est is not None else 120.0
        beat_times = [round(float(b), 3) for b in beats_arr if 0.0 <= float(b) <= cursor]
    except Exception:
        beat_times = [round(t, 3) for t in np.arange(0.25, cursor, 0.5)]

    master_wav = pub_audio / "episode_master.wav"
    run_ffmpeg(
        [
            "-i",
            str(voice_raw),
            "-i",
            str(bed_wav),
            "-filter_complex",
            (
                "[0:a]highpass=f=85,equalizer=f=3000:t=q:w=1.4:g=2.2,"
                "acompressor=threshold=-18dB:ratio=3:attack=4:release=50:makeup=2.2,volume=1.35[v];"
                "[1:a]volume=0.32[b];"
                "[v][b]amix=inputs=2:duration=first:dropout_transition=1,alimiter=limit=0.95[aout]"
            ),
            "-map",
            "[aout]",
            "-ar",
            "44100",
            "-ac",
            "2",
            str(master_wav),
        ]
    )

    # Nettoyage des fichiers temporaires intermédiaires (*_pre.wav et *_list.txt)
    for pattern in ("*_pre.wav", "*_list.txt"):
        for tmp_file in work.glob(pattern):
            try:
                tmp_file.unlink(missing_ok=True)
            except OSError:
                pass

    out_json = {
        "episodeId": ep["episodeId"],
        "brand": ep.get("brand", "HISTOIRES VRAIES"),
        "themeId": ep.get("themeId", "claudeCream"),
        "audioFile": "audio/episode_master.wav",
        "durationSec": round(cursor, 3),
        "bpm": round(bpm_val, 1),
        "beats": beat_times,
        "captionPosition": ep.get("captionPosition", "top"),
        "showMascot": ep.get("showMascot", True),
        "ctaPrefix": str(ep.get("ctaPrefix") or "").strip(),
        "ctaKeyword": str(ep.get("ctaKeyword") or "").strip(),
        "scenes": out_scenes,
        "words": all_words,
    }
    json_out_path = data_dir / "current_episode.json"
    json_out_path.write_text(json.dumps(out_json, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[4/4] PRET POUR REMOTION ! -> {json_out_path} ({cursor:.2f}s, {len(all_words)} mots)")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
