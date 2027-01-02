"""
Viral Studio Hub — Bibliothèque de Voix & Personnages (100 % Gratuit & Local).

Combine :
- Voix neurales françaises instantanées (Edge-TTS)
- Voix IA expressives + clonage zero-shot sur GPU (Chatterbox Multilingual RTX)
- Chaînes DSP FFmpeg sur mesure pour styles célèbres (Rick, Morty, Bob, Cinéma, PS2, Mascotte IA, Cyberpunk)
- Bibliothèque persistante de voix clonées personnalisées (assets/voices/custom_voices.json)
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import ipaddress
import json
import re
import socket
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

# Force UTF-8 stdio on Windows (prevents cp1252 UnicodeEncodeError on emojis/accents!)
for _stream in (sys.stdout, sys.stderr, sys.stdin):
    try:
        if _stream and hasattr(_stream, "reconfigure"):
            _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

import imageio_ffmpeg

REMOTION_DIR = Path(__file__).resolve().parent
_SIBLING_ASSETS = REMOTION_DIR.parent / "studio-video-ia" / "assets"
ASSETS_DIR = _SIBLING_ASSETS if _SIBLING_ASSETS.exists() else (REMOTION_DIR / "assets")
VOICES_DIR = ASSETS_DIR / "voices"
PREVIEW_DIR = REMOTION_DIR / "_audio_build" / "previews"
CUSTOM_META = VOICES_DIR / "custom_voices.json"
LEGACY_VOICE_REF = ASSETS_DIR / "voice_ref.wav"

VOICES_DIR.mkdir(parents=True, exist_ok=True)
PREVIEW_DIR.mkdir(parents=True, exist_ok=True)

SAFE_VOICE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
MAX_FISH_DOWNLOAD_BYTES = 25 * 1024 * 1024  # 25 MB
MAX_FISH_SEARCH_BYTES = 2 * 1024 * 1024     # 2 MB
MAX_MEDIA_DOWNLOAD_BYTES = 50 * 1024 * 1024  # 50 MB
ALLOWED_FISH_DOMAINS = ("fish.audio",)
ALLOWED_YTDLP_EXTRACTORS = [
    "youtube",
    "youtube:tab",
    "Instagram",
    "TikTok",
    "Soundcloud",
    "Vimeo",
    "Twitch.*",
    "twitter",
    "X",
]
ALLOWED_MEDIA_DOMAINS = (
    "youtube.com",
    "youtu.be",
    "instagram.com",
    "tiktok.com",
    "soundcloud.com",
    "vimeo.com",
    "twitch.tv",
    "x.com",
    "twitter.com",
)


def _validate_voice_id(voice_id: str) -> str:
    if not isinstance(voice_id, str) or not SAFE_VOICE_ID_RE.fullmatch(voice_id):
        raise ValueError("Identifiant de voix invalide.")
    return voice_id


def _ensure_within(path: Path, base: Path) -> Path:
    resolved = path.resolve()
    base_resolved = base.resolve()
    if not resolved.is_relative_to(base_resolved):
        raise ValueError("Chemin hors du répertoire autorisé.")
    return resolved


def _is_public_ip(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return bool(
        ip.is_global
        and not ip.is_private
        and not ip.is_loopback
        and not ip.is_link_local
        and not ip.is_multicast
        and not ip.is_reserved
        and not ip.is_unspecified
    )


def _validate_public_https_url(url: str, allowed_domains: tuple[str, ...]) -> str:
    clean = str(url or "").strip()
    parsed = urllib.parse.urlsplit(clean)
    if parsed.scheme.lower() != "https":
        raise ValueError("URL invalide : seul le protocole https:// est autorisé.")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("URL invalide : les identifiants dans l'URL sont interdits.")
    if parsed.port not in (None, 443):
        raise ValueError("URL invalide : seul le port HTTPS 443 est autorisé.")
    host = (parsed.hostname or "").lower().rstrip(".")
    if not host:
        raise ValueError("URL invalide : nom d'hôte manquant.")
    if not any(host == d or host.endswith(f".{d}") for d in allowed_domains):
        raise ValueError(f"Domaine non autorisé : {host}")
    try:
        addr_infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise ValueError(f"Impossible de résoudre le domaine {host}") from exc
    if not addr_infos:
        raise ValueError(f"Aucune adresse IP résolue pour {host}")
    for info in addr_infos:
        ip_str = info[4][0]
        if not _is_public_ip(ip_str):
            raise ValueError(f"Adresse IP privée ou locale bloquée pour {host}")
    return clean


class _SafeNoRedirectOrAllowlistedHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, allowed_domains: tuple[str, ...], max_redirects: int = 2) -> None:
        self.allowed_domains = allowed_domains
        self.max_redirects = max_redirects
        self._redirects = 0

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self._redirects += 1
        if self._redirects > self.max_redirects:
            raise ValueError("Trop de redirections HTTP.")
        validated = _validate_public_https_url(newurl, self.allowed_domains)
        return super().redirect_request(req, fp, code, msg, headers, validated)

DEFAULT_TEST_PHRASE = (
    "Attends une seconde ! Tu vas jamais croire ce qui vient de se passer dans cette histoire complètement folle !"
)

BUILTIN_VOICES: list[dict[str, Any]] = [
    # --- NARRATEURS PRO ---
    {
        "id": "chatterbox_clone",
        "name": "Ma Voix Clonée (Chatterbox)",
        "emoji": "🎙️",
        "category": "narrator",
        "badge": "🚀 Chatterbox RTX • Clone",
        "desc": "Ta propre voix clonée à partir de assets/voice_ref.wav (ou voix Chatterbox par défaut si non enregistrée).",
        "engine": "chatterbox",
        "useLegacyRef": True,
        "exaggeration": 0.56,
        "cfg_weight": 0.52,
        "tempo": 1.07,
    },
    {
        "id": "chatterbox_default",
        "name": "Narrateur Viral (Chatterbox RTX)",
        "emoji": "🔥",
        "category": "narrator",
        "badge": "🚀 Chatterbox RTX • Expressif",
        "desc": "Voix IA locale expressive sur GPU NVIDIA, intonations naturelles parfaites pour les histoires TikTok.",
        "engine": "chatterbox",
        "useLegacyRef": False,
        "exaggeration": 0.58,
        "cfg_weight": 0.50,
        "tempo": 1.07,
    },
    {
        "id": "remy_fr",
        "name": "Rémy (FR • Viral TikTok Expressif)",
        "emoji": "🚀",
        "category": "narrator",
        "badge": "⚡ Instantané • Top FR",
        "desc": "Voix masculine multilingue ultra-naturelle et dynamique — la meilleure voix instantanée pour TikTok & Reels.",
        "engine": "edge",
        "edgeVoice": "fr-FR-RemyMultilingualNeural",
        "edgeRate": "+8%",
        "edgePitch": "+0Hz",
        "af": "highpass=f=85,equalizer=f=3200:t=q:w=1.4:g=2.4",
    },
    {
        "id": "henri_fr",
        "name": "Henri (FR • Storyteller Classique)",
        "emoji": "🎙️",
        "category": "narrator",
        "badge": "⚡ Instantané • Top FR",
        "desc": "Voix masculine française très propre, idéale pour histoires vraies, business et style Avatar de Claude.",
        "engine": "edge",
        "edgeVoice": "fr-FR-HenriNeural",
        "edgeRate": "+7%",
        "edgePitch": "+0Hz",
        "af": "highpass=f=85,equalizer=f=3000:t=q:w=1.4:g=2.2",
    },
    {
        "id": "vivienne_fr",
        "name": "Vivienne (FR • Expressive & Moderne)",
        "emoji": "💎",
        "category": "narrator",
        "badge": "⚡ Instantané • Top FR",
        "desc": "Voix féminine multilingue chaleureuse et très naturelle, parfaite pour psychologie et anecdotes.",
        "engine": "edge",
        "edgeVoice": "fr-FR-VivienneMultilingualNeural",
        "edgeRate": "+7%",
        "edgePitch": "+0Hz",
        "af": "highpass=f=90,equalizer=f=3400:t=q:w=1.4:g=2.0",
    },
    {
        "id": "denise_fr",
        "name": "Denise (FR • Documentaire Net)",
        "emoji": "📰",
        "category": "narrator",
        "badge": "⚡ Instantané • FR",
        "desc": "Voix féminine française claire et rythmée pour formats explicatifs, tech et actualités.",
        "engine": "edge",
        "edgeVoice": "fr-FR-DeniseNeural",
        "edgeRate": "+6%",
        "edgePitch": "+0Hz",
        "af": "highpass=f=90,equalizer=f=3400:t=q:w=1.4:g=2.0",
    },
    {
        "id": "eloise_fr",
        "name": "Éloïse (FR • Jeune & Enjouée)",
        "emoji": "🌟",
        "category": "narrator",
        "badge": "⚡ Instantané • Jeune",
        "desc": "Timbre jeune, vif et expressif — super efficace pour formats ludiques, « Dans ma ville » ou mascottes.",
        "engine": "edge",
        "edgeVoice": "fr-FR-EloiseNeural",
        "edgeRate": "+8%",
        "edgePitch": "+0Hz",
        "af": "highpass=f=110,equalizer=f=3600:t=q:w=1.3:g=2.0",
    },
    {
        "id": "yves_fr",
        "name": "Yves (FR • Storyteller Pro)",
        "emoji": "🇫🇷",
        "category": "narrator",
        "badge": "⚡ Instantané • FR",
        "desc": "Voix masculine française fluide, rythmée et claire — aperçu en moins de 2 secondes.",
        "engine": "edge",
        "edgeVoice": "fr-FR-YvesNeural",
        "edgeRate": "+8%",
        "edgePitch": "+0Hz",
        "af": "highpass=f=85,equalizer=f=3200:t=q:w=1.4:g=2.5",
    },
    {
        "id": "yvette_fr",
        "name": "Yvette (FR • Claire & Posée)",
        "emoji": "✨",
        "category": "narrator",
        "badge": "⚡ Instantané • FR",
        "desc": "Voix féminine française nette et chaleureuse, idéale pour anecdotes, psychologie et culture.",
        "engine": "edge",
        "edgeVoice": "fr-FR-YvetteNeural",
        "edgeRate": "+6%",
        "edgePitch": "+0Hz",
        "af": "highpass=f=90,equalizer=f=3500:t=q:w=1.4:g=2.0",
    },
    {
        "id": "gerard_be",
        "name": "Gérard (BE • Grave & Mystère)",
        "emoji": "🕵️",
        "category": "narrator",
        "badge": "⚡ Instantané • Grave",
        "desc": "Timbre profond et posé, parfait pour les formats mystères, finance sombre et dossiers secrets.",
        "engine": "edge",
        "edgeVoice": "fr-BE-GerardNeural",
        "edgeRate": "+4%",
        "edgePitch": "-4Hz",
        "af": "highpass=f=75,equalizer=f=180:t=q:w=1.2:g=2.5",
    },
    {
        "id": "charline_be",
        "name": "Charline (BE • Dynamique)",
        "emoji": "⚡",
        "category": "narrator",
        "badge": "⚡ Instantané • Énergie",
        "desc": "Voix féminine vive et moderne, idéale pour des Shorts rapides et des hooks percutants.",
        "engine": "edge",
        "edgeVoice": "fr-BE-CharlineNeural",
        "edgeRate": "+10%",
        "edgePitch": "+2Hz",
        "af": "highpass=f=95,equalizer=f=3600:t=q:w=1.3:g=2.2",
    },
    {
        "id": "fabrice_ch",
        "name": "Fabrice (CH • Essai Vidéo)",
        "emoji": "🎬",
        "category": "narrator",
        "badge": "⚡ Instantané • Posé",
        "desc": "Narration fluide et structurée, très efficace pour le style Avatar de Claude ou NateAssets.",
        "engine": "edge",
        "edgeVoice": "fr-CH-FabriceNeural",
        "edgeRate": "+6%",
        "edgePitch": "+0Hz",
        "af": "highpass=f=85,equalizer=f=2800:t=q:w=1.4:g=2.0",
    },
    {
        "id": "antoine_ca",
        "name": "Antoine (QC • Décontracté)",
        "emoji": "🍁",
        "category": "narrator",
        "badge": "⚡ Instantané • Fun",
        "desc": "Accent québécois vivant et spontané, super efficace pour l'humour et le format « Dans ma ville ».",
        "engine": "edge",
        "edgeVoice": "fr-CA-AntoineNeural",
        "edgeRate": "+9%",
        "edgePitch": "+0Hz",
        "af": "highpass=f=85,equalizer=f=3000:t=q:w=1.4:g=2.0",
    },
    # --- PERSONNAGES & POP CULTURE ---
    {
        "id": "char_rick",
        "name": "Rick (Savant Fou — style Rick & Morty)",
        "emoji": "🧪",
        "category": "character",
        "badge": "🎭 Personnage • Style Rick",
        "desc": "Voix rapide, sarcastique et râpeuse façon savant fou. Colle un lien YouTube/Insta ou importe 10 s de Rick pour un clonage Chatterbox exact !",
        "engine": "edge",
        "cloneable": True,
        "edgeVoice": "fr-FR-HenriNeural",
        "edgeRate": "+16%",
        "edgePitch": "-10Hz",
        "af": (
            "aresample=44100,asetrate=44100*0.92,aresample=44100,atempo=1.10,"
            "highpass=f=115,equalizer=f=950:t=q:w=1.1:g=4.5,"
            "equalizer=f=2600:t=q:w=1.3:g=3.5,acompressor=threshold=-20dB:ratio=4:attack=3:release=40:makeup=3"
        ),
    },
    {
        "id": "char_morty",
        "name": "Morty (Ado Paniqué — style Rick & Morty)",
        "emoji": "😰",
        "category": "character",
        "badge": "🎭 Personnage • Style Morty",
        "desc": "Voix aiguë, stressée et pressée façon ado en panique. Colle un lien YouTube/Insta ou importe 10 s de Morty pour un clonage Chatterbox exact !",
        "engine": "edge",
        "cloneable": True,
        "edgeVoice": "fr-FR-RemyMultilingualNeural",
        "edgeRate": "+16%",
        "edgePitch": "+16Hz",
        "af": (
            "aresample=44100,asetrate=44100*1.18,aresample=44100,atempo=0.89,"
            "highpass=f=145,equalizer=f=2300:t=q:w=1.2:g=3.2,"
            "tremolo=f=6.5:d=0.12"
        ),
    },
    {
        "id": "char_spongebob",
        "name": "Bob (Cartoon Hyperactif)",
        "emoji": "🧽",
        "category": "character",
        "badge": "🎭 Personnage • Cartoon",
        "desc": "Voix ultra-aiguë, joviale et bondissante, parfaite pour les histoires absurdes et memes TikTok.",
        "engine": "edge",
        "cloneable": True,
        "edgeVoice": "fr-FR-EloiseNeural",
        "edgeRate": "+16%",
        "edgePitch": "+18Hz",
        "af": (
            "aresample=44100,asetrate=44100*1.20,aresample=44100,atempo=0.88,"
            "highpass=f=180,equalizer=f=3200:t=q:w=1.1:g=3.5"
        ),
    },
    {
        "id": "char_trailer",
        "name": "Voix Cinéma / Bande-Annonce (style Togi)",
        "emoji": "🎥",
        "category": "character",
        "badge": "🎭 Personnage • Épique",
        "desc": "Timbre ultra-grave de bande-annonce hollywoodienne avec basses profondes et compression radio.",
        "engine": "edge",
        "cloneable": True,
        "edgeVoice": "fr-BE-GerardNeural",
        "edgeRate": "-2%",
        "edgePitch": "-14Hz",
        "af": (
            "aresample=44100,asetrate=44100*0.84,aresample=44100,atempo=1.17,"
            "equalizer=f=110:t=q:w=1.0:g=5.5,equalizer=f=2800:t=q:w=1.4:g=3.0,"
            "acompressor=threshold=-22dB:ratio=4.5:attack=5:release=60:makeup=4"
        ),
    },
    {
        "id": "char_claude",
        "name": "Mascotte Pixel IA (style Avatar de Claude)",
        "emoji": "👾",
        "category": "character",
        "badge": "🎭 Personnage • IA Cute",
        "desc": "Voix claire, vive et légèrement plus haute façon petite mascotte IA ultra-sympathique.",
        "engine": "edge",
        "cloneable": True,
        "edgeVoice": "fr-FR-RemyMultilingualNeural",
        "edgeRate": "+10%",
        "edgePitch": "+10Hz",
        "af": (
            "aresample=44100,asetrate=44100*1.08,aresample=44100,atempo=0.95,"
            "highpass=f=120,equalizer=f=3600:t=q:w=1.3:g=2.8"
        ),
    },
    {
        "id": "char_ps2",
        "name": "Personnage Rétro PS2 (style 3DDamien)",
        "emoji": "🕹️",
        "category": "character",
        "badge": "🎭 Personnage • PS2 2002",
        "desc": "Grain audio lo-fi console PlayStation 2 (bandpass radio années 2000) pour cinématiques rétro.",
        "engine": "edge",
        "cloneable": True,
        "edgeVoice": "fr-CH-FabriceNeural",
        "edgeRate": "+4%",
        "edgePitch": "-4Hz",
        "af": (
            "highpass=f=300,lowpass=f=3800,equalizer=f=1400:t=q:w=1.2:g=4.0,"
            "acompressor=threshold=-18dB:ratio=4:attack=4:release=40:makeup=3"
        ),
    },
    {
        "id": "char_cyber",
        "name": "IA Cyberpunk / Robot",
        "emoji": "🤖",
        "category": "character",
        "badge": "🎭 Personnage • Sci-Fi",
        "desc": "Voix futuriste avec micro-résonance métallique, idéale pour sujets IA, tech ou dystopie.",
        "engine": "edge",
        "cloneable": True,
        "edgeVoice": "fr-FR-YvesNeural",
        "edgeRate": "+6%",
        "edgePitch": "-6Hz",
        "af": (
            "highpass=f=130,aecho=0.8:0.6:14|24:0.45|0.3,"
            "equalizer=f=2200:t=q:w=1.2:g=4.5,acompressor=threshold=-18dB:ratio=3.5:attack=3:release=40:makeup=2.5"
        ),
    },
]

_CHATTERBOX_CACHE: Any = None


def run_ffmpeg(args: list[str]) -> None:
    cmd = [imageio_ffmpeg.get_ffmpeg_exe(), "-y", *args]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")
    if res.returncode != 0:
        raise RuntimeError(f"FFmpeg error:\n{res.stderr[-1200:]}")


def load_custom_voices() -> list[dict[str, Any]]:
    if not CUSTOM_META.exists():
        return []
    try:
        data = json.loads(CUSTOM_META.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return data
    except Exception:
        pass
    return []


def save_custom_voices(items: list[dict[str, Any]]) -> None:
    VOICES_DIR.mkdir(parents=True, exist_ok=True)
    CUSTOM_META.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")


def list_all_voices() -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for v in BUILTIN_VOICES:
        item = dict(v)
        clone_wav = VOICES_DIR / f"{item['id']}.wav"
        if item.get("useLegacyRef"):
            has_clone = LEGACY_VOICE_REF.exists()
            item["hasCloneSample"] = has_clone
            item["refWav"] = str(LEGACY_VOICE_REF) if has_clone else None
        elif clone_wav.exists():
            item["hasCloneSample"] = True
            item["refWav"] = str(clone_wav)
            item["engine"] = "chatterbox"
            item["badge"] = "🟢 Clone Chatterbox Exact"
        else:
            item["hasCloneSample"] = False
            item["refWav"] = None
        out.append(item)

    for cv in load_custom_voices():
        cid = cv.get("id", "")
        wav_path = VOICES_DIR / f"{cid}.wav"
        if not cid or not wav_path.exists():
            continue
        out.append(
            {
                "id": cid,
                "name": cv.get("name", cid),
                "emoji": cv.get("emoji", "🎭"),
                "category": "custom",
                "badge": "🟢 Ma Bibliothèque • Clone RTX",
                "desc": cv.get("desc", "Voix clonée personnalisée (Chatterbox RTX 5060)."),
                "engine": "chatterbox",
                "cloneable": True,
                "hasCloneSample": True,
                "refWav": str(wav_path),
                "exaggeration": float(cv.get("exaggeration", 0.58)),
                "cfg_weight": float(cv.get("cfg_weight", 0.50)),
                "tempo": float(cv.get("tempo", 1.06)),
            }
        )
    return out


def get_voice(voice_id: str) -> dict[str, Any]:
    all_v = list_all_voices()
    for v in all_v:
        if v["id"] == voice_id:
            return v
    return all_v[0]


def _is_allowed_https_url_syntax(url: str, allowed_domains: tuple[str, ...]) -> bool:
    """Fast syntactic validation for returned sample URLs (https:// on allowlisted domains, no userinfo/non-443 port)."""
    try:
        parsed = urllib.parse.urlsplit(str(url or "").strip())
    except Exception:
        return False
    if parsed.scheme.lower() != "https":
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    if parsed.port not in (None, 443):
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    return bool(host) and any(host == d or host.endswith(f".{d}") for d in allowed_domains)


def clean_voice_sample(src: Path, dst: Path, start_s: float = 0.0, duration_s: float = 12.0) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    args: list[str] = []
    if start_s > 0:
        args.extend(["-ss", f"{start_s:.2f}"])
    args.extend(["-protocol_whitelist", "file,pipe", "-i", str(src)])
    if duration_s > 0:
        args.extend(["-t", f"{duration_s:.2f}"])
    args.extend(
        [
            "-af",
            (
                "highpass=f=85,lowpass=f=11000,"
                "silenceremove=start_periods=1:start_duration=0.05:start_threshold=-40dB,"
                "loudnorm=I=-16:TP=-1.5:LRA=11"
            ),
            "-ar",
            "24000",
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            str(dst),
        ]
    )
    run_ffmpeg(args)


def register_custom_voice(name: str, src_file: Path, emoji: str = "🎭", desc: str = "", start_s: float = 0.0, duration_s: float = 12.0) -> dict[str, Any]:
    slug = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_") or "voix"
    cid = f"custom_{slug}_{int(time.time()) % 10000}"
    dst = VOICES_DIR / f"{cid}.wav"
    clean_voice_sample(src_file, dst, start_s=start_s, duration_s=duration_s)

    items = load_custom_voices()
    entry = {
        "id": cid,
        "name": name.strip() or "Voix Personnalisée",
        "emoji": (emoji.strip() or "🎭")[:4],
        "desc": desc.strip() or "Voix de personnage clonée en local (Chatterbox RTX).",
        "exaggeration": 0.58,
        "cfg_weight": 0.50,
        "tempo": 1.06,
    }
    items.append(entry)
    save_custom_voices(items)
    return get_voice(cid)


def upgrade_builtin_clone(voice_id: str, src_file: Path, start_s: float = 0.0, duration_s: float = 12.0) -> dict[str, Any]:
    voice_id = _validate_voice_id(voice_id)
    builtin_ids = {v["id"] for v in BUILTIN_VOICES}
    if voice_id not in builtin_ids:
        raise ValueError(f"Voix intégrée inconnue : {voice_id}")
    if voice_id == "chatterbox_clone":
        target = LEGACY_VOICE_REF
    else:
        target = _ensure_within(VOICES_DIR / f"{voice_id}.wav", VOICES_DIR)
    clean_voice_sample(src_file, target, start_s=start_s, duration_s=duration_s)
    return get_voice(voice_id)


def download_audio_from_url(url: str, tmp_dir: Path) -> Path:
    """Download best audio track from allowlisted media URLs using yt-dlp."""
    import yt_dlp

    url = _validate_public_https_url(url, ALLOWED_MEDIA_DOMAINS)

    tmp_dir.mkdir(parents=True, exist_ok=True)
    stem = f"dl_{int(time.time())}_{hashlib.md5(url.encode('utf-8')).hexdigest()[:8]}"
    out_tmpl = str(tmp_dir / f"{stem}.%(ext)s")

    def _match_filter(info: dict[str, Any], *, incomplete: bool = False) -> str | None:
        if info.get("is_live"):
            return "Live streams not allowed"
        proto = str(info.get("protocol") or "").lower()
        if proto and not (proto == "https" or proto.startswith("https+") or proto == "m3u8_native"):
            return f"Protocol not allowed: {proto}"
        media_url = info.get("url")
        if isinstance(media_url, str) and media_url and not media_url.lower().startswith("https://"):
            return "Only HTTPS media streams are allowed"
        return None

    ydl_opts: dict[str, Any] = {
        "format": "bestaudio[protocol=https]/bestaudio[protocol=m3u8_native]/best[protocol=https]/bestaudio/best",
        "outtmpl": out_tmpl,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "ffmpeg_location": imageio_ffmpeg.get_ffmpeg_exe(),
        "socket_timeout": 25,
        "max_filesize": MAX_MEDIA_DOWNLOAD_BYTES,
        "allowed_extractors": ALLOWED_YTDLP_EXTRACTORS,
        "match_filter": _match_filter,
    }
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=True)
        fname = ydl.prepare_filename(info)

    p = Path(fname)
    if not p.exists():
        matches = sorted(tmp_dir.glob(f"{stem}.*"))
        if matches:
            p = matches[0]
        else:
            raise RuntimeError("Impossible de récupérer la piste audio depuis ce lien.")

    if p.stat().st_size > MAX_MEDIA_DOWNLOAD_BYTES:
        p.unlink(missing_ok=True)
        raise ValueError("Fichier audio téléchargé trop volumineux (max 50 Mo).")
    return p


def clone_from_url_custom(url: str, name: str, emoji: str = "🎭", desc: str = "", start_s: float = 0.0, duration_s: float = 12.0) -> dict[str, Any]:
    tmp_dir = REMOTION_DIR / "_audio_build" / "url_downloads"
    dl_file = download_audio_from_url(url, tmp_dir)
    try:
        return register_custom_voice(name, dl_file, emoji=emoji, desc=desc, start_s=start_s, duration_s=duration_s)
    finally:
        dl_file.unlink(missing_ok=True)


def clone_from_url_upgrade(url: str, voice_id: str, start_s: float = 0.0, duration_s: float = 12.0) -> dict[str, Any]:
    tmp_dir = REMOTION_DIR / "_audio_build" / "url_downloads"
    dl_file = download_audio_from_url(url, tmp_dir)
    try:
        return upgrade_builtin_clone(voice_id, dl_file, start_s=start_s, duration_s=duration_s)
    finally:
        dl_file.unlink(missing_ok=True)


def fish_search(query: str = "", language: str = "fr", page_size: int = 18, sort_by: str = "task_count") -> dict[str, Any]:
    """Query Fish Audio public voice catalog (no API key required)."""
    params: dict[str, Any] = {
        "page_size": max(1, min(30, int(page_size))),
        "sort_by": sort_by or "task_count",
    }
    if language and language != "all":
        params["language"] = language
    if query and query.strip():
        params["title"] = query.strip()

    url = _validate_public_https_url(
        "https://api.fish.audio/model?" + urllib.parse.urlencode(params),
        ALLOWED_FISH_DOMAINS,
    )
    opener = urllib.request.build_opener(_SafeNoRedirectOrAllowlistedHandler(ALLOWED_FISH_DOMAINS, max_redirects=2))
    req = urllib.request.Request(url, headers={"User-Agent": "ViralStudioHub/1.0"})
    with opener.open(req, timeout=15) as r:
        content_len = r.headers.get("Content-Length")
        if content_len and content_len.isdigit() and int(content_len) > MAX_FISH_SEARCH_BYTES:
            raise ValueError("Réponse Fish Audio trop volumineuse (max 2 Mo).")
        raw = r.read(MAX_FISH_SEARCH_BYTES + 1)
        if len(raw) > MAX_FISH_SEARCH_BYTES:
            raise ValueError("Réponse Fish Audio trop volumineuse (max 2 Mo).")
        data = json.loads(raw.decode("utf-8"))

    items: list[dict[str, Any]] = []
    for it in data.get("items", []):
        samples = it.get("samples") or []
        audio_url = None
        sample_text = ""
        for s in samples:
            cand = s.get("audio")
            if cand and _is_allowed_https_url_syntax(cand, ALLOWED_FISH_DOMAINS):
                audio_url = str(cand).strip()
                sample_text = s.get("text") or ""
                break
        if not audio_url:
            continue
        author_obj = it.get("author") or {}
        items.append(
            {
                "id": it.get("_id"),
                "title": (it.get("title") or "Sans titre").strip(),
                "description": (it.get("description") or "").strip()[:160],
                "tags": (it.get("tags") or [])[:6],
                "languages": it.get("languages") or [],
                "taskCount": int(it.get("task_count") or 0),
                "author": author_obj.get("nickname") or "",
                "sampleUrl": audio_url,
                "sampleText": sample_text[:140],
            }
        )
    return {"total": int(data.get("total") or len(items)), "items": items}


def fish_import(fish_id: str, title: str, sample_url: str, emoji: str = "🐟", desc: str = "") -> dict[str, Any]:
    """Download a public Fish Audio voice preview sample and register it in local Chatterbox library."""
    safe_url = _validate_public_https_url(sample_url, ALLOWED_FISH_DOMAINS)

    tmp_dir = (REMOTION_DIR / "_audio_build" / "fish_downloads").resolve()
    tmp_dir.mkdir(parents=True, exist_ok=True)
    safe_fid = re.sub(r"[^a-zA-Z0-9_-]", "", fish_id or "")[:24] or str(int(time.time()))
    tmp_mp3 = _ensure_within(tmp_dir / f"fish_{safe_fid}.mp3", tmp_dir)

    opener = urllib.request.build_opener(_SafeNoRedirectOrAllowlistedHandler(ALLOWED_FISH_DOMAINS, max_redirects=2))
    req = urllib.request.Request(safe_url, headers={"User-Agent": "ViralStudioHub/1.0"})
    total_bytes = 0
    try:
        with opener.open(req, timeout=20) as r:
            content_len = r.headers.get("Content-Length")
            if content_len and content_len.isdigit() and int(content_len) > MAX_FISH_DOWNLOAD_BYTES:
                raise ValueError("Échantillon audio trop volumineux (max 25 Mo).")
            with tmp_mp3.open("wb") as fh:
                while True:
                    chunk = r.read(65536)
                    if not chunk:
                        break
                    total_bytes += len(chunk)
                    if total_bytes > MAX_FISH_DOWNLOAD_BYTES:
                        raise ValueError("Échantillon audio trop volumineux (max 25 Mo).")
                    fh.write(chunk)
    except Exception:
        tmp_mp3.unlink(missing_ok=True)
        raise

    cid = _validate_voice_id(f"fish_{safe_fid}")
    dst = _ensure_within(VOICES_DIR / f"{cid}.wav", VOICES_DIR)
    try:
        clean_voice_sample(tmp_mp3, dst, start_s=0.0, duration_s=14.0)
    finally:
        tmp_mp3.unlink(missing_ok=True)

    items = [x for x in load_custom_voices() if x.get("id") != cid]
    clean_title = title.strip() or "Voix Fish Audio"
    entry = {
        "id": cid,
        "name": f"{clean_title} (Fish Audio)",
        "emoji": (emoji.strip() or "🐟")[:4],
        "desc": desc.strip() or "Voix importée depuis la bibliothèque publique Fish Audio (synthèse locale Chatterbox RTX).",
        "source": "fish_audio",
        "fishId": safe_fid,
        "exaggeration": 0.56,
        "cfg_weight": 0.50,
        "tempo": 1.06,
    }
    items.append(entry)
    save_custom_voices(items)
    return get_voice(cid)


def delete_custom_voice(voice_id: str) -> bool:
    voice_id = _validate_voice_id(voice_id)
    # For builtin characters with an uploaded clone, remove the uploaded clone to revert to stylized preset
    builtin_ids = {v["id"] for v in BUILTIN_VOICES}
    if voice_id in builtin_ids:
        wav_path = LEGACY_VOICE_REF if voice_id == "chatterbox_clone" else _ensure_within(VOICES_DIR / f"{voice_id}.wav", VOICES_DIR)
        if wav_path.exists():
            wav_path.unlink(missing_ok=True)
            return True
        return False

    items = load_custom_voices()
    kept = [x for x in items if x.get("id") != voice_id]
    save_custom_voices(kept)
    _ensure_within(VOICES_DIR / f"{voice_id}.wav", VOICES_DIR).unlink(missing_ok=True)
    return len(kept) != len(items)


def _get_chatterbox() -> Any:
    global _CHATTERBOX_CACHE
    if _CHATTERBOX_CACHE is None:
        import torch
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS

        device = "cuda" if torch.cuda.is_available() else "cpu"
        _CHATTERBOX_CACHE = ChatterboxMultilingualTTS.from_pretrained(device=device)
    return _CHATTERBOX_CACHE


async def _edge_tts_to_mp3(text: str, edge_voice: str, rate: str, pitch: str, out_mp3: Path) -> None:
    import edge_tts

    comm = edge_tts.Communicate(text=text, voice=edge_voice, rate=rate, pitch=pitch)
    await comm.save(str(out_mp3))


def normalize_wav_exact(wav_path: Path, target_rms_db: float = -14.0) -> None:
    """
    True active-speech RMS normalization (-14.0 dBFS) + transparent soft-clip limiter.
    Ensures EVERY voice (Edge-TTS, Characters, Chatterbox, Fish Audio) plays at the exact same loud, clear volume.
    """
    import numpy as np
    import soundfile as sf

    y, sr = sf.read(str(wav_path), dtype="float32")
    if y.ndim > 1:
        y = y.mean(axis=1)
    if len(y) == 0:
        return

    # Measure RMS over active speech samples (above -45 dBFS) so pauses don't skew gain
    abs_y = np.abs(y)
    active = y[abs_y > 0.0056]
    if len(active) < int(0.05 * sr):
        active = y
    rms = float(np.sqrt(np.mean(active.astype(np.float64) ** 2) + 1e-12))
    target_rms = 10.0 ** (target_rms_db / 20.0)
    gain = min(12.0, max(0.15, target_rms / rms))
    y = y * gain

    # Soft knee limiter above 0.78 -> max ceiling 0.94 (prevents harsh clipping while keeping loudness uniform)
    ceiling = 0.94
    knee = 0.78
    over = np.abs(y) > knee
    if np.any(over):
        sign = np.sign(y[over])
        excess = (np.abs(y[over]) - knee) / (ceiling - knee)
        y[over] = sign * (knee + (ceiling - knee) * np.tanh(excess))

    sf.write(str(wav_path), y.astype(np.float32), sr, subtype="PCM_16")


def synthesize_to_wav(
    voice_id: str,
    text: str,
    out_wav: Path,
    tts_model: Any = None,
    override_exag: float | None = None,
    override_cfg: float | None = None,
    override_tempo: float | None = None,
    fallback_ref_wav: str | None = None,
) -> Path:
    """
    Generate a clean 44.1 kHz mono WAV file normalized to exact -14.0 dBFS RMS
    for any voice in the library (Edge-TTS + FFmpeg character DSP OR Chatterbox Multilingual RTX).
    """
    voice = get_voice(voice_id)
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    engine = voice.get("engine", "edge")

    if engine == "chatterbox":
        import soundfile as sf

        tts = tts_model if tts_model is not None else _get_chatterbox()
        exag = override_exag if override_exag is not None else float(voice.get("exaggeration", 0.56))
        cfg = override_cfg if override_cfg is not None else float(voice.get("cfg_weight", 0.52))
        tempo = override_tempo if override_tempo is not None else float(voice.get("tempo", 1.06))

        kwargs: dict[str, Any] = {"language_id": "fr", "exaggeration": exag, "cfg_weight": cfg}
        ref = voice.get("refWav") or fallback_ref_wav
        if ref and Path(ref).exists():
            kwargs["audio_prompt_path"] = str(ref)

        raw_w = out_wav.with_suffix(".raw.wav")
        wav_t = tts.generate(text, **kwargs)
        sf.write(str(raw_w), wav_t.squeeze().cpu().numpy(), tts.sr)

        af = (
            "silenceremove=start_periods=1:start_duration=0.04:start_threshold=-38dB,"
            "areverse,"
            "silenceremove=start_periods=1:start_duration=0.04:start_threshold=-38dB,"
            "areverse,"
            f"atempo={tempo:.2f}"
        )
        run_ffmpeg(["-i", str(raw_w), "-af", af, "-ar", "44100", "-ac", "1", "-c:a", "pcm_s16le", str(out_wav)])
        raw_w.unlink(missing_ok=True)
        normalize_wav_exact(out_wav, target_rms_db=-14.0)
        return out_wav

    # Edge-TTS + optional character DSP chain (with automatic retry against transient WS drops)
    tmp_mp3 = out_wav.with_suffix(".edge.mp3")
    last_err: Exception | None = None
    for attempt in range(3):
        try:
            asyncio.run(
                _edge_tts_to_mp3(
                    text=text,
                    edge_voice=voice.get("edgeVoice", "fr-FR-YvesNeural"),
                    rate=voice.get("edgeRate", "+6%"),
                    pitch=voice.get("edgePitch", "+0Hz"),
                    out_mp3=tmp_mp3,
                )
            )
            if tmp_mp3.exists() and tmp_mp3.stat().st_size > 128:
                last_err = None
                break
        except Exception as e:
            last_err = e
            time.sleep(0.4 * (attempt + 1))
    if last_err is not None:
        raise last_err
    base_af = voice.get("af", "")
    trim = (
        "silenceremove=start_periods=1:start_duration=0.03:start_threshold=-40dB,"
        "areverse,"
        "silenceremove=start_periods=1:start_duration=0.03:start_threshold=-40dB,"
        "areverse"
    )
    full_af = f"{trim},{base_af}" if base_af else trim
    run_ffmpeg(["-i", str(tmp_mp3), "-af", full_af, "-ar", "44100", "-ac", "1", "-c:a", "pcm_s16le", str(out_wav)])
    tmp_mp3.unlink(missing_ok=True)
    normalize_wav_exact(out_wav, target_rms_db=-14.0)
    return out_wav


def main() -> None:
    parser = argparse.ArgumentParser(description="Viral Studio Hub — Bibliothèque de Voix & Testeur")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("list")

    p_prev = sub.add_parser("preview")
    p_prev.add_argument("--voice-id", required=True)
    p_prev.add_argument("--text", default=DEFAULT_TEST_PHRASE)
    p_prev.add_argument("--out", required=True)

    p_add = sub.add_parser("add-custom")
    p_add.add_argument("--name", required=True)
    p_add.add_argument("--file", required=True)
    p_add.add_argument("--emoji", default="🎭")
    p_add.add_argument("--desc", default="")
    p_add.add_argument("--start", type=float, default=0.0)
    p_add.add_argument("--duration", type=float, default=12.0)

    p_upg = sub.add_parser("upgrade-clone")
    p_upg.add_argument("--voice-id", required=True)
    p_upg.add_argument("--file", required=True)
    p_upg.add_argument("--start", type=float, default=0.0)
    p_upg.add_argument("--duration", type=float, default=12.0)

    p_url_add = sub.add_parser("clone-url-custom")
    p_url_add.add_argument("--url", required=True)
    p_url_add.add_argument("--name", required=True)
    p_url_add.add_argument("--emoji", default="🎭")
    p_url_add.add_argument("--desc", default="")
    p_url_add.add_argument("--start", type=float, default=0.0)
    p_url_add.add_argument("--duration", type=float, default=12.0)

    p_url_upg = sub.add_parser("clone-url-upgrade")
    p_url_upg.add_argument("--url", required=True)
    p_url_upg.add_argument("--voice-id", required=True)
    p_url_upg.add_argument("--start", type=float, default=0.0)
    p_url_upg.add_argument("--duration", type=float, default=12.0)

    p_fsearch = sub.add_parser("fish-search")
    p_fsearch.add_argument("--query", default="")
    p_fsearch.add_argument("--language", default="fr")
    p_fsearch.add_argument("--limit", type=int, default=18)

    p_fimp = sub.add_parser("fish-import")
    p_fimp.add_argument("--fish-id", required=True)
    p_fimp.add_argument("--title", required=True)
    p_fimp.add_argument("--sample-url", required=True)
    p_fimp.add_argument("--emoji", default="🐟")
    p_fimp.add_argument("--desc", default="")

    p_del = sub.add_parser("delete")
    p_del.add_argument("--voice-id", required=True)

    sub.add_parser("worker")

    args = parser.parse_args()
    if args.cmd == "worker":
        # Persistent single-process preview worker: keeps Chatterbox warm on GPU (2-3s previews, zero OOM!)
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                req_id = req.get("id")
                t0 = time.time()
                vid = _validate_voice_id(str(req.get("voiceId") or ""))
                out_p = _ensure_within(Path(req["out"]), PREVIEW_DIR)
                synthesize_to_wav(vid, str(req["text"]), out_p)
                resp = {"id": req_id, "ok": True, "out": str(out_p), "elapsedSec": round(time.time() - t0, 2)}
            except Exception as exc:
                resp = {"id": req_id, "ok": False, "error": str(exc)}
            print("VSH_JSON::" + json.dumps(resp, ensure_ascii=True), flush=True)
        return
    if args.cmd == "list":
        print(json.dumps({"voices": list_all_voices(), "defaultPhrase": DEFAULT_TEST_PHRASE}, ensure_ascii=True))
    elif args.cmd == "preview":
        t0 = time.time()
        vid = _validate_voice_id(args.voice_id)
        out_p = _ensure_within(Path(args.out), PREVIEW_DIR)
        synthesize_to_wav(vid, args.text, out_p)
        print(json.dumps({"ok": True, "out": str(out_p), "elapsedSec": round(time.time() - t0, 2)}, ensure_ascii=True))
    elif args.cmd == "add-custom":
        v = register_custom_voice(args.name, Path(args.file), emoji=args.emoji, desc=args.desc, start_s=args.start, duration_s=args.duration)
        print(json.dumps({"ok": True, "voice": v}, ensure_ascii=True))
    elif args.cmd == "upgrade-clone":
        v = upgrade_builtin_clone(args.voice_id, Path(args.file), start_s=args.start, duration_s=args.duration)
        print(json.dumps({"ok": True, "voice": v}, ensure_ascii=True))
    elif args.cmd == "clone-url-custom":
        v = clone_from_url_custom(args.url, args.name, emoji=args.emoji, desc=args.desc, start_s=args.start, duration_s=args.duration)
        print(json.dumps({"ok": True, "voice": v}, ensure_ascii=True))
    elif args.cmd == "clone-url-upgrade":
        v = clone_from_url_upgrade(args.url, args.voice_id, start_s=args.start, duration_s=args.duration)
        print(json.dumps({"ok": True, "voice": v}, ensure_ascii=True))
    elif args.cmd == "fish-search":
        res = fish_search(query=args.query, language=args.language, page_size=args.limit)
        print(json.dumps({"ok": True, **res}, ensure_ascii=True))
    elif args.cmd == "fish-import":
        v = fish_import(args.fish_id, args.title, args.sample_url, emoji=args.emoji, desc=args.desc)
        print(json.dumps({"ok": True, "voice": v}, ensure_ascii=True))
    elif args.cmd == "delete":
        removed = delete_custom_voice(args.voice_id)
        print(json.dumps({"ok": removed}, ensure_ascii=True))


if __name__ == "__main__":
    main()
