import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { trackFeature } from "./telemetry.mjs";

const PORT = Number(process.env.PORT || 3456);
const SESSION_TOKEN = crypto.randomBytes(32).toString("hex");
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const WIN_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const SAFE_MEDIA_PROP_RE = /^(?:uploads\/)?[a-zA-Z0-9._-]{1,128}$/;
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' https://*.fish.audio blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self';",
};
const ALLOWED_MEDIA_EXTS = new Set([".mp4", ".webm", ".mov", ".png", ".jpg", ".jpeg", ".webp", ".wav", ".mp3"]);
const ALLOWED_AUDIO_UPLOAD_EXTS = new Set([".wav", ".mp3", ".m4a", ".ogg", ".flac", ".aac", ".webm", ".mp4", ".mov"]);
const BINARY_UPLOAD_ROUTES = new Set([
  "/api/upload-media",
  "/api/upload-voice",
  "/api/voices/add-custom",
  "/api/voices/upgrade-clone",
]);
const ALLOWED_FISH_DOMAINS = ["fish.audio"];
const ALLOWED_CLONE_MEDIA_DOMAINS = [
  "youtube.com",
  "youtu.be",
  "instagram.com",
  "tiktok.com",
  "soundcloud.com",
  "vimeo.com",
  "twitch.tv",
  "x.com",
  "twitter.com",
];

function isValidSessionToken(token) {
  if (typeof token !== "string") return false;
  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(SESSION_TOKEN, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isSafeId(val) {
  return typeof val === "string" && SAFE_ID_RE.test(val) && !WIN_RESERVED_NAME_RE.test(val);
}

function sanitizeSafeEpisodeId(rawVal, fallback = "video-custom") {
  const cleaned = String(rawVal || fallback)
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 64);
  if (!cleaned || WIN_RESERVED_NAME_RE.test(cleaned)) return fallback;
  return cleaned;
}

function isWithinDir(targetPath, baseDir) {
  try {
    const realBase = fs.realpathSync(baseDir);
    const realTarget = fs.realpathSync(targetPath);
    if (process.platform === "win32") {
      const b = realBase.toLowerCase();
      const t = realTarget.toLowerCase();
      return t === b || t.startsWith(b + path.sep);
    }
    return realTarget === realBase || realTarget.startsWith(realBase + path.sep);
  } catch {
    return false;
  }
}

function isPathPrefixWithin(candidatePath, baseDir) {
  const normBase = path.resolve(baseDir);
  const normTarget = path.resolve(candidatePath);
  if (process.platform === "win32") {
    return normTarget.toLowerCase().startsWith(normBase.toLowerCase() + path.sep);
  }
  return normTarget.startsWith(normBase + path.sep);
}

function validateAllowedHttpsUrl(rawUrl, allowedDomains) {
  const s = String(rawUrl || "").trim();
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== "443") return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return null;
  const ok = allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
  return ok ? s : null;
}

function sanitizeUploadFilename(rawName, allowedExts, fallbackStem = "media") {
  const base = path.basename(String(rawName || ""));
  const ext = path.extname(base).toLowerCase();
  if (!allowedExts.has(ext)) return null;
  const stemRaw = path.basename(base, path.extname(base));
  const stem = stemRaw.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || fallbackStem;
  return `${stem}${ext}`;
}

function validateEpisodeScenes(episode) {
  if (!episode || typeof episode !== "object" || !Array.isArray(episode.scenes) || episode.scenes.length === 0) {
    return "L'épisode doit contenir au moins une scène valide.";
  }
  for (const sc of episode.scenes) {
    if (!sc || typeof sc !== "object" || !isSafeId(String(sc.id || ""))) {
      return "Identifiant de scène invalide (autorisé : a-z, A-Z, 0-9, _, -, max 64 caractères).";
    }
    const props = sc.visual && typeof sc.visual === "object" ? sc.visual.props : null;
    if (props && typeof props === "object") {
      for (const propKey of ["videoSrc", "imageSrc", "src"]) {
        const val = props[propKey];
        if (val !== undefined && val !== null && val !== "") {
          if (typeof val !== "string") {
            return `Propriété média invalide (${propKey}).`;
          }
          const trimmed = val.trim();
          if (
            trimmed.includes("..") ||
            trimmed.includes("\\") ||
            trimmed.includes(":") ||
            !SAFE_MEDIA_PROP_RE.test(trimmed)
          ) {
            return `Chemin média non autorisé dans ${propKey}.`;
          }
        }
      }
    }
  }
  if (episode.voiceId !== undefined && episode.voiceId !== null && episode.voiceId !== "" && !isSafeId(String(episode.voiceId))) {
    return "Identifiant de voix invalide.";
  }
  return null;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Portable paths (work both in Hugo's workspace and on any fresh clone!)
const REMOTION_DIR = path.resolve(__dirname, "..");
const SCRATCH_SIBLING_PY = path.resolve(REMOTION_DIR, "..", "studio-video-ia");
const LOCAL_VENV_PY = path.join(REMOTION_DIR, ".venv", "Scripts", "python.exe");
const SIBLING_VENV_PY = path.join(SCRATCH_SIBLING_PY, ".venv", "Scripts", "python.exe");
const PYTHON_EXE = fs.existsSync(LOCAL_VENV_PY)
  ? LOCAL_VENV_PY
  : fs.existsSync(SIBLING_VENV_PY)
  ? SIBLING_VENV_PY
  : "python";

const ASSETS_DIR = fs.existsSync(path.join(SCRATCH_SIBLING_PY, "assets"))
  ? path.join(SCRATCH_SIBLING_PY, "assets")
  : path.join(REMOTION_DIR, "assets");
fs.mkdirSync(ASSETS_DIR, { recursive: true });

const VOICE_REF = path.join(ASSETS_DIR, "voice_ref.wav");
const VOICE_TEST = path.join(ASSETS_DIR, "voice_test_chatterbox.wav");
const VOICE_STUDIO_PY = fs.existsSync(path.join(REMOTION_DIR, "voice_studio.py"))
  ? path.join(REMOTION_DIR, "voice_studio.py")
  : path.join(SCRATCH_SIBLING_PY, "voice_studio.py");
const VOICE_LIB_PY = path.join(REMOTION_DIR, "voice_library.py");
const FAVORITES_FILE = path.join(ASSETS_DIR, "voices", "favorite_voices.json");
const PREVIEW_DIR = path.join(REMOTION_DIR, "_audio_build", "previews");
fs.mkdirSync(PREVIEW_DIR, { recursive: true });

function loadVoiceFavorites() {
  try {
    if (!fs.existsSync(FAVORITES_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(FAVORITES_FILE, "utf8"));
    return Array.isArray(parsed) ? [...new Set(parsed.map(String))] : [];
  } catch {
    return [];
  }
}

function saveVoiceFavorites(list) {
  fs.mkdirSync(path.dirname(FAVORITES_FILE), { recursive: true });
  const unique = [...new Set(list.map(String))];
  fs.writeFileSync(FAVORITES_FILE, JSON.stringify(unique, null, 2), "utf8");
  return unique;
}

const DOCS_DIR = path.join(os.homedir(), "Documents", "Creations-Antigravity");
const DOCS_VIDEOS = path.join(DOCS_DIR, "Videos");
const DOCS_TOOLS = path.join(DOCS_DIR, "Outils-Studio-IA");
const PUBLIC_UI = path.join(__dirname, "public");
const PUBLIC_UI_REAL = fs.realpathSync(PUBLIC_UI);
const INDEX_HTML_REAL = path.join(PUBLIC_UI_REAL, "index.html");
const INDEX_HTML_CACHED = (() => {
  try {
    const html = fs.readFileSync(INDEX_HTML_REAL, "utf8");
    const metaTag = `<meta name="vsh-token" content="${SESSION_TOKEN}" />`;
    return html.includes("<head>")
      ? html.replace("<head>", `<head>\n  ${metaTag}`)
      : `${metaTag}\n${html}`;
  } catch {
    return null;
  }
})();
const UPLOADS_DIR = path.join(REMOTION_DIR, "public", "uploads");
const MAX_PREVIEW_FILES = 50;
const VOICE_WORKER_IDLE_MS = 5 * 60 * 1000;
const SSE_THROTTLE_MS = 150;

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(DOCS_VIDEOS, { recursive: true });

let cachedVoicesPayload = null;
function invalidateVoicesCache() {
  cachedVoicesPayload = null;
}

function prunePreviewDir() {
  try {
    const entries = fs
      .readdirSync(PREVIEW_DIR)
      .filter((f) => f.toLowerCase().endsWith(".wav"))
      .map((f) => {
        const full = path.join(PREVIEW_DIR, f);
        try {
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    if (entries.length <= MAX_PREVIEW_FILES) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = entries.length - MAX_PREVIEW_FILES;
    for (let i = 0; i < excess; i++) {
      try { fs.unlinkSync(entries[i].full); } catch {}
    }
  } catch {}
}

// Live render job state
let currentJob = {
  running: false,
  stage: "idle",
  progress: 0,
  logs: [],
  outputVideo: null,
  error: null,
};
const sseClients = new Set();
let sseFlushTimer = null;
let sseLastSentAt = 0;

function flushBroadcastJob() {
  if (sseFlushTimer) {
    clearTimeout(sseFlushTimer);
    sseFlushTimer = null;
  }
  sseLastSentAt = Date.now();
  if (sseClients.size === 0) return;
  const payload = `data: ${JSON.stringify(currentJob)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function broadcastJob(forceImmediate = false) {
  if (sseClients.size === 0) return;
  const isTransition =
    forceImmediate ||
    currentJob.stage === "done" ||
    currentJob.stage === "error" ||
    currentJob.stage === "audio_ready";
  if (isTransition) {
    flushBroadcastJob();
    return;
  }
  const elapsed = Date.now() - sseLastSentAt;
  if (elapsed >= SSE_THROTTLE_MS) {
    flushBroadcastJob();
  } else if (!sseFlushTimer) {
    sseFlushTimer = setTimeout(flushBroadcastJob, SSE_THROTTLE_MS - elapsed);
  }
}

function appendLog(line) {
  const clean = line.replace(/\r/g, "").trim();
  if (!clean) return;
  currentJob.logs.push(clean);
  if (currentJob.logs.length > 140) currentJob.logs.shift();

  const mRend = clean.match(/Rendered\s+(\d+)\/(\d+)/);
  if (mRend) {
    const pct = Math.round((Number(mRend[1]) / Math.max(1, Number(mRend[2]))) * 55);
    currentJob.progress = Math.min(95, 40 + pct);
  } else if (clean.includes("[2/4]")) {
    currentJob.progress = 15;
  } else if (clean.includes("[3/4]")) {
    currentJob.progress = 32;
  } else if (clean.includes("[4/4]")) {
    currentJob.progress = 40;
  }
  broadcastJob();
}

const PRESETS = [
  {
    styleId: "claude-avatar",
    name: "Avatar de Claude",
    badge: "60 FPS • Minimaliste",
    desc: "Fond crème ou dark épuré, mascotte pixel animée (clignements + lip-sync), cartes 3D, compteurs et sous-titres avec poignées.",
    themeId: "claudeCream",
    showMascot: true,
    episode: {
      episodeId: "claude-style-demo",
      brand: "HISTOIRES VRAIES",
      themeId: "claudeCream",
      captionPosition: "top",
      showMascot: true,
      scenes: [
        {
          id: "scene_01",
          mood: "shocked",
          headline: "L'erreur la plus chère de l'aviation",
          visual: {
            type: "boarding_pass",
            props: {
              airline: "AMERICAN AIRLINES",
              year: "1987",
              title: "AAirpass À VIE",
              subtitle: "Vols illimités en 1re Classe • Monde entier",
              price: "250 000 $",
              holder: "S. ROTHSTEIN",
            },
          },
          text: "En mille neuf cent quatre-vingt-sept, American Airlines a vendu un pass avion illimité à vie en première classe pour deux cent cinquante mille dollars !",
        },
        {
          id: "scene_02",
          mood: "celebrate",
          headline: "Un rythme complètement fou",
          visual: {
            type: "counter",
            props: { badge: "EN 21 ANS", target: 10000, prefix: "+", suffix: " VOLS", label: "en première classe dans le monde entier" },
          },
          text: "En vingt et un ans, un seul banquier de Chicago a pris plus de dix mille vols et accumulé trente millions de miles gratuits !",
        },
        {
          id: "scene_03",
          mood: "shocked",
          headline: "La facture finale",
          visual: {
            type: "bar_compare",
            props: { title: "PAYÉ VS COÛT RÉEL", leftVal: "250 000 $", leftLabel: "Prix du pass", rightVal: "21 000 000 $", rightLabel: "Coût réel", multiplier: "×84 PLUS CHER" },
          },
          text: "Quand la compagnie fait les comptes, il leur a coûté vingt et un millions de dollars ! Ils ont annulé son pass directement à l'aéroport.",
        },
        {
          id: "scene_04",
          mood: "happy",
          headline: "À toi de trancher !",
          visual: {
            type: "verdict",
            props: { opt1: "GÉNIE", desc1: "Il a juste suivi le contrat", opt2: "ABUS TOTAL", desc2: "Annulation méritée" },
          },
          text: "Note un en commentaire si c'est un génie, ou deux si la compagnie avait raison d'annuler !",
        },
      ],
    },
  },
  {
    styleId: "nate-assets",
    name: "NateAssets 3D Glass",
    badge: "60 FPS • Dark 3D Glow",
    desc: "Esthétique sombre luxueuse (émeraude / bleu nuit), caméra profondeur Z, cartes verre dépoli (glassmorphism) et courbes néon.",
    themeId: "nateEmerald",
    showMascot: false,
    episode: {
      episodeId: "nate-glass-440m",
      brand: "FINANCE LAB",
      themeId: "nateEmerald",
      captionPosition: "top",
      showMascot: false,
      scenes: [
        {
          id: "scene_01",
          mood: "shocked",
          headline: "45 minutes pour tout perdre",
          visual: {
            type: "nate_glass_3d",
            props: { badge: "BUG DE TRADING • 2012", metric: "-440 000 000 $", subtitle: "Perdus en 45 minutes par Knight Capital" },
          },
          text: "Comment une seule ligne de code oubliée a-t-elle fait perdre quatre cent quarante millions de dollars en seulement quarante-cinq minutes ?",
        },
        {
          id: "scene_02",
          mood: "thinking",
          headline: "L'erreur fatale",
          visual: {
            type: "notifications",
            props: {
              items: [
                { icon: "🖥️", title: "8 serveurs à mettre à jour", body: "1 seul serveur oublié par un technicien", tag: "09:30" },
                { icon: "⚡", title: "4 millions d'ordres envoyés", body: "Achats chers, reventes à perte en boucle", tag: "ALERTE" },
                { icon: "📉", title: "10 millions perdus / minute", body: "L'entreprise fait quasi faillite en 1 heure", tag: "CRASH" },
              ],
            },
          },
          text: "En deux mille douze, un technicien oublie de mettre à jour un seul serveur sur huit. À l'ouverture de Wall Street, un vieux bug se réveille et brûle dix millions par minute !",
        },
        {
          id: "scene_03",
          mood: "shocked",
          headline: "La leçon",
          visual: {
            type: "verdict",
            props: { opt1: "HUMAIN", desc1: "Un simple oubli fatal", opt2: "SYSTÈME", desc2: "Aucune sécurité automatique" },
          },
          text: "Pour toi, c'est la faute du développeur ou du système ? Note un ou deux en commentaire !",
        },
      ],
    },
  },
  {
    styleId: "in-my-city",
    name: "In My City — Vraie Ville 3D",
    badge: "🧊 VRAIE 3D WebGL • 60 FPS",
    desc: "Format viral « Dans ma ville… » en vraie 3D temps réel : bâtiments qui surgissent du sol, voitures animées, caméra orbitale, zéro mascotte Claude.",
    themeId: "cityDay",
    showMascot: false,
    episode: {
      episodeId: "dans-ma-ville-3d",
      brand: "DANS MA VILLE",
      themeId: "cityDay",
      captionPosition: "bottom",
      showMascot: false,
      ctaPrefix: "Commente",
      ctaKeyword: "TA TAILLE",
      scenes: [
        {
          id: "scene_01",
          mood: "shocked",
          headline: "Chaque mensonge = -5 cm",
          visual: {
            type: "city_3d_blocks",
            props: { rule: "DANS MA VILLE, CHAQUE MENSONGE TE FAIT RÉTRÉCIR DE 5 CM" },
          },
          text: "Dans ma ville, chaque fois que tu dis un mensonge, tu rétrécis instantanément de cinq centimètres !",
        },
        {
          id: "scene_02",
          mood: "thinking",
          headline: "Le chaos total",
          visual: {
            type: "city_3d_blocks",
            props: {},
          },
          text: "Un simple « j'arrive dans cinq minutes » et tu perds cinq centimètres. En entretien d'embauche, les gens disparaissent carrément sous la table !",
        },
        {
          id: "scene_03",
          mood: "celebrate",
          headline: "Tu mesurerais combien ?",
          visual: {
            type: "product_3d_showcase",
            props: {},
          },
          text: "Sois honnête : combien de centimètres tu mesurerais aujourd'hui dans cette ville ? Dis-le en commentaire !",
        },
      ],
    },
  },
  {
    styleId: "ps2-3ddamien",
    name: "3DDamien — PS2 Rétro",
    badge: "CRT • Low-Poly 2000s",
    desc: "Cinématique rétro PlayStation 2 avec scanlines CRT, ambiance nocturne néon et support direct de tes clips générés dans WanGP.",
    themeId: "ps2Retro",
    showMascot: false,
    episode: {
      episodeId: "ps2-retro-demo",
      brand: "PS2 ARCHIVES",
      themeId: "ps2Retro",
      captionPosition: "top",
      showMascot: false,
      scenes: [
        {
          id: "scene_01",
          mood: "neutral",
          headline: "Minuit • Station-service",
          visual: {
            type: "ps2_cutscene",
            props: { hud: "PS2 // CAM-01 // 03:14 AM", caption: "« T'as payé le plein ? »" },
          },
          text: "Il est trois heures du matin dans une station-service déserte. Le caissier me regarde sans cligner des yeux et me demande si j'ai une carte de fidélité.",
        },
        {
          id: "scene_02",
          mood: "shocked",
          headline: "La réponse absurde",
          visual: {
            type: "ps2_cutscene",
            props: { hud: "PS2 // CAM-02 // DIALOGUE", caption: "« Frère je suis venu acheter un chewing-gum. »" },
          },
          text: "Je lui réponds que je suis juste venu acheter un paquet de chewing-gum à un euro. Il me répond : c'est exactement ce qu'un suspect dirait !",
        },
      ],
    },
  },
  {
    styleId: "togi-3d",
    name: "Togi — 3D Cinéma",
    badge: "WanGP Clips + 60 FPS",
    desc: "Montage ultra-nerveux 60 fps pour assembler tes clips 3D Pixar/cinéma générés gratuitement dans WanGP ou Open Higgsfield.",
    themeId: "claudeDark",
    showMascot: false,
    episode: {
      episodeId: "togi-3d-demo",
      brand: "3D STORIES",
      themeId: "claudeDark",
      captionPosition: "bottom",
      showMascot: false,
      scenes: [
        {
          id: "scene_01",
          mood: "shocked",
          headline: "Scène 1 — Clip 3D WanGP",
          visual: { type: "video_clip", props: { caption: "Glisse ton clip 3D WanGP (.mp4) ici" } },
          text: "Tu peux importer tes clips trois D générés gratuitement dans WanGP juste ici, et Remotion ajoute la voix, le rythme et les sous-titres à soixante images par seconde !",
        },
      ],
    },
  },
  {
    styleId: "reel-studio-pro",
    name: "Studio Reel Pro (@blandine)",
    badge: "60 FPS • Rythme & SFX",
    desc: "Fond bleu-pétrole studio, cartes 3D empilées avec timecode, badges flottants, onde audio réactive, blancs coupés serrés et SFX sur chaque beat.",
    themeId: "reelTeal",
    showMascot: false,
    episode: {
      episodeId: "reel-studio-pro-demo",
      brand: "STUDIO REEL PRO",
      themeId: "reelTeal",
      captionPosition: "top",
      showMascot: false,
      scenes: [
        {
          id: "scene_01",
          mood: "shocked",
          headline: "Arrête de payer 497 €",
          visual: {
            type: "reel_stack",
            props: {
              title: "Montage IA 60 FPS",
              subtitle: "Blancs coupés • Sous-titres mot à mot • Bruitages auto",
              starburst: "497 € → 0 €",
            },
          },
          text: "Tous les créateurs vendent des formations hors de prix pour monter des vidéos virales avec l'IA, alors que tu peux tout faire gratuitement en local !",
        },
        {
          id: "scene_02",
          mood: "celebrate",
          headline: "Rythme + SFX synchronisés",
          visual: {
            type: "reel_stack",
            props: {
              title: "Zéro blanc. Zéro temps mort.",
              subtitle: "Chaque changement de scène déclenche pop, whoosh & animation 3D",
              starburst: "60 FPS NATIF",
            },
          },
          text: "Chaque silence est coupé au millimètre, chaque mot s'affiche en haut dans la zone sécurisée, et chaque transition claque avec un bruitage synchronisé !",
        },
      ],
    },
  },
  {
    styleId: "motionmaxxed-pro",
    name: "MotionMaxxed Pro (@bartholomew)",
    badge: "60 FPS • Courbes & Beats",
    desc: "Grille sombre façon terminal dev (#0D1117), typographie serrée -0.045em, courbes softLand/snapSettle, synchro beats librosa et timeline 5 pistes en direct.",
    themeId: "motionGrid",
    showMascot: false,
    episode: {
      episodeId: "motionmaxxed-pro-demo",
      brand: "MOTION CODE LAB",
      themeId: "motionGrid",
      captionPosition: "top",
      showMascot: false,
      scenes: [
        {
          id: "scene_01",
          mood: "happy",
          headline: "Les 5 briques du motion design par code",
          visual: {
            type: "daw_timeline",
            props: {
              command: "$ viral-studio --fps=60 --beats=librosa",
              badge: "MAXXED • 0 €",
              title: "Zéro animation plate.",
              subtitle: "Courbes softLand + snapSettle + beats détectés automatiquement",
            },
          },
          text: "Oublie les diaporamas linéaires sans âme : avec des courbes calibrées, la détection de beats librosa et des sous-titres alignés à la milliseconde, ton code devient un vrai studio motion design !",
        },
        {
          id: "scene_02",
          mood: "celebrate",
          headline: "Tout tourne en synchro sur 5 pistes",
          visual: {
            type: "daw_timeline",
            props: {
              command: "librosa.beat.beat_track(y, sr, units='time')",
              badge: "BEAT SYNC LIVE",
              title: "Chaque coupe tombe sur le beat.",
              subtitle: "Film • Référence • Courbes • Beats • Mots synchronisés",
            },
          },
          text: "Regarde les cinq pistes travailler ensemble en temps réel : chaque carte, chaque mot et chaque halo pulse exactement sur le rythme de la musique à soixante images par seconde !",
        },
      ],
    },
  },
  {
    styleId: "studio-3d-webgl",
    name: "Vraie 3D Studio WebGL (@bytebene)",
    badge: "🧊 VRAIE 3D • Three.js 60 FPS",
    desc: "Rendu 100 % différent de Claude : vraie 3D WebGL plein écran (caméra orbitale, reflets métalliques, trou noir 3D, colonnes data 3D), zéro mascotte, sous-titres pastille bleue & cubes CTA.",
    themeId: "studio3dBlue",
    showMascot: false,
    episode: {
      episodeId: "studio-3d-demo",
      brand: "TECH 3D LAB",
      themeId: "studio3dBlue",
      captionPosition: "bottom",
      showMascot: false,
      ctaPrefix: "Commente",
      ctaKeyword: "GUIDE",
      scenes: [
        {
          id: "scene_01",
          mood: "shocked",
          headline: "Ceci n'est pas de la 2D.",
          visual: { type: "studio_3d_stage", props: {} },
          text: "Tout ce que tu vois à l'écran en ce moment est rendu en vraie trois D temps réel avec de vraies lumières, des reflets et une caméra qui bouge !",
        },
        {
          id: "scene_02",
          mood: "thinking",
          headline: "Même la lumière n'échappe pas.",
          visual: { type: "planet_3d_cosmos", props: {} },
          text: "Tu peux passer d'un studio tech noir brillant à un trou noir spatial en rotation, sans payer aucun abonnement ni outil cloud !",
        },
        {
          id: "scene_03",
          mood: "celebrate",
          headline: "Des chiffres en 3D.",
          visual: { type: "product_3d_showcase", props: {} },
          text: "Et pour tes résultats ou tes comparatifs, tes graphiques prennent carrément vie en colonnes trois D lumineuses sur un podium !",
        },
      ],
    },
  },
];

const WANGP_PROMPTS = [
  {
    style: "Studio Reel Pro (Marionnette 3D / Claymation @blandine)",
    prompt: "Stylized 3D sculpted claymation puppet character wearing a cozy knit sweater in a glowing dark-teal studio, expressive hands holding a glowing yellow badge, Pixar tactile lighting, crisp depth of field, 9:16 vertical",
  },
  {
    style: "3DDamien (PS2 Rétro)",
    prompt: "Early 2000s PlayStation 2 video game cutscene, chunky low-poly 3D character standing in a moody neon convenience store at night, stiff retro character animation, CRT scanline atmosphere, 9:16 vertical",
  },
  {
    style: "Togi (3D Pixar Cinéma)",
    prompt: "Stylized 3D animated short film, Pixar movie lighting, expressive young 3D character reacting in disbelief inside a vibrant modern bedroom, smooth cinematic camera push-in, 9:16 vertical",
  },
  {
    style: "In My City (Toy 3D / Claymation)",
    prompt: "Miniature tilt-shift 3D toy-brick town square, colorful plastic blocks and tiny quirky characters walking down the street, handcrafted stop-motion claymation vibe, warm morning sunlight, 9:16 vertical",
  },
];

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function readBodyBuffer(req, maxBytes = 150 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("File too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function streamRequestToFile(req, destPath, maxBytes = 150 * 1024 * 1024) {
  const cl = Number(req.headers["content-length"]);
  if (Number.isFinite(cl) && cl > maxBytes) {
    req.resume();
    throw new Error("File too large");
  }
  let total = 0;
  const byteLimiter = new Transform({
    transform(chunk, _enc, cb) {
      total += chunk.length;
      if (total > maxBytes) {
        cb(new Error("File too large"));
        return;
      }
      cb(null, chunk);
    },
  });
  const ws = fs.createWriteStream(destPath, { flags: "wx" });
  try {
    await pipeline(req, byteLimiter, ws);
    return total;
  } catch (err) {
    try { fs.unlinkSync(destPath); } catch {}
    throw err;
  }
}

function listVideos() {
  const seen = new Map();
  for (const dir of [DOCS_VIDEOS, path.join(REMOTION_DIR, "out")]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.toLowerCase().endsWith(".mp4")) continue;
      const full = path.join(dir, f);
      const st = fs.statSync(full);
      if (!seen.has(f) || st.mtimeMs > seen.get(f).mtimeMs) {
        seen.set(f, {
          name: f,
          path: full,
          sizeMB: Number((st.size / (1024 * 1024)).toFixed(2)),
          mtimeMs: st.mtimeMs,
          url: `/media/video/${encodeURIComponent(f)}`,
        });
      }
    }
  }
  return Array.from(seen.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function streamFileRange(req, res, filePath, contentType) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m || stat.size === 0) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      res.end("Range Not Satisfiable");
      return;
    }
    let start;
    let end;
    if (m[1] === "" && m[2] !== "") {
      const suffix = parseInt(m[2], 10);
      if (!Number.isInteger(suffix) || suffix <= 0) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end("Range Not Satisfiable");
        return;
      }
      start = Math.max(0, stat.size - suffix);
      end = stat.size - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] !== "" ? parseInt(m[2], 10) : stat.size - 1;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end >= stat.size) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      res.end("Range Not Satisfiable");
      return;
    }
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      "Content-Type": contentType,
    });
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  } else {
    res.writeHead(200, { "Content-Length": stat.size, "Content-Type": contentType });
    const stream = fs.createReadStream(filePath);
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }
}

const PY_ENV = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };

function runProcess(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true, env: PY_ENV });
    child.stdout.on("data", (d) => d.toString("utf8").split("\n").forEach(appendLog));
    child.stderr.on("data", (d) => d.toString("utf8").split("\n").forEach(appendLog));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with code ${code}`));
    });
  });
}

const CURRENT_EPISODE_JSON = path.join(REMOTION_DIR, "src", "data", "current_episode.json");
const CURRENT_MASTER_WAV = path.join(REMOTION_DIR, "public", "audio", "episode_master.wav");

async function startRenderPipeline(episode, mode = "full") {
  stopVoiceWorker(); // Free GPU VRAM before full video audio + Remotion render
  const isVideoOnly = mode === "video_only";
  const isAudioOnly = mode === "audio_only";

  currentJob = {
    running: true,
    stage: isVideoOnly ? "remotion" : "audio",
    progress: isVideoOnly ? 45 : 5,
    logs: [
      isVideoOnly
        ? "Re-rendu MP4 60 fps depuis les sous-titres corrigés (sans regénérer la voix)..."
        : isAudioOnly
          ? "Préparation voix-off + synchro Faster-Whisper pour édition de timeline..."
          : "Démarrage génération audio...",
    ],
    outputVideo: null,
    error: null,
  };
  broadcastJob();

  try {
    let safeId = sanitizeSafeEpisodeId(episode?.episodeId, "video-custom");

    if (!isVideoOnly) {
      const sceneErr = validateEpisodeScenes(episode);
      if (sceneErr) throw new Error(sceneErr);
      const epPath = path.join(REMOTION_DIR, "episodes", `${safeId}.json`);
      fs.mkdirSync(path.dirname(epPath), { recursive: true });
      fs.writeFileSync(epPath, JSON.stringify(episode, null, 2), "utf8");

      await runProcess(PYTHON_EXE, [path.join(REMOTION_DIR, "prepare_remotion_audio.py"), epPath], REMOTION_DIR);

      if (isAudioOnly) {
        currentJob.running = false;
        currentJob.stage = "audio_ready";
        currentJob.progress = 48;
        appendLog("Audio & sous-titres prêts ! Tu peux corriger les mots ci-dessous puis lancer le rendu MP4.");
        broadcastJob();
        return;
      }
    } else {
      if (!fs.existsSync(CURRENT_EPISODE_JSON)) {
        throw new Error("Aucun audio/épisode préparé. Clique d'abord sur « Préparer Voix + Sous-titres ».");
      }
      const cur = JSON.parse(fs.readFileSync(CURRENT_EPISODE_JSON, "utf8"));
      safeId = sanitizeSafeEpisodeId(episode?.episodeId || cur.episodeId, "video-custom");
    }

    currentJob.stage = "remotion";
    currentJob.progress = 45;
    appendLog("Audio prêt ! Lancement du rendu Remotion 1080x1920 @ 60 fps...");

    const outName = `${safeId}_60fps.mp4`;
    const outPath = path.join(REMOTION_DIR, "out", outName);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });

    await runProcess("cmd.exe", ["/c", "npx.cmd", "remotion", "render", "src/index.ts", "ViralShort", `out/${outName}`, "--codec=h264"], REMOTION_DIR);

    const docDst = path.join(DOCS_VIDEOS, outName);
    fs.copyFileSync(outPath, docDst);
    appendLog(`TERMINÉ ! Vidéo copiée dans Documents : ${docDst}`);

    currentJob.running = false;
    currentJob.stage = "done";
    currentJob.progress = 100;
    currentJob.outputVideo = `/media/video/${encodeURIComponent(outName)}`;
    broadcastJob();
  } catch (err) {
    currentJob.running = false;
    currentJob.stage = "error";
    currentJob.error = String(err.message || err);
    appendLog(`ERREUR : ${currentJob.error}`);
    broadcastJob();
  }
}

// Persistent single-process voice preview worker (serialized queue -> zero GPU OOM, warm ~2-3s Chatterbox!)
let voiceWorker = null;
let voiceWorkerBuf = "";
let voiceWorkerIdleTimer = null;
let voiceReqSeq = 1;
const voicePending = new Map();
let voiceQueue = Promise.resolve();

function resetVoiceWorkerIdleTimer() {
  if (voiceWorkerIdleTimer) {
    clearTimeout(voiceWorkerIdleTimer);
    voiceWorkerIdleTimer = null;
  }
  if (!voiceWorker) return;
  voiceWorkerIdleTimer = setTimeout(() => {
    voiceWorkerIdleTimer = null;
    if (voiceWorker && voicePending.size === 0) {
      console.log("[VSH] Worker vocal inactif depuis 5 min -> arrêt automatique pour libérer GPU/RAM.");
      stopVoiceWorker();
    }
  }, VOICE_WORKER_IDLE_MS);
  if (typeof voiceWorkerIdleTimer.unref === "function") {
    voiceWorkerIdleTimer.unref();
  }
}

function stopVoiceWorker() {
  if (voiceWorkerIdleTimer) {
    clearTimeout(voiceWorkerIdleTimer);
    voiceWorkerIdleTimer = null;
  }
  if (voiceWorker) {
    try { voiceWorker.kill(); } catch {}
    voiceWorker = null;
    voiceWorkerBuf = "";
  }
  for (const [, p] of voicePending) {
    p.reject(new Error("Worker vocal redémarré"));
  }
  voicePending.clear();
}

function ensureVoiceWorker() {
  if (voiceWorker && !voiceWorker.killed && voiceWorker.exitCode === null) {
    resetVoiceWorkerIdleTimer();
    return voiceWorker;
  }
  const child = spawn(PYTHON_EXE, ["-u", VOICE_LIB_PY, "worker"], { cwd: REMOTION_DIR, windowsHide: true, env: PY_ENV });
  voiceWorker = child;
  voiceWorkerBuf = "";
  resetVoiceWorkerIdleTimer();

  child.stdout.on("data", (chunk) => {
    voiceWorkerBuf += chunk.toString("utf8");
    const lines = voiceWorkerBuf.split(/\r?\n/);
    voiceWorkerBuf = lines.pop() || "";
    for (const line of lines) {
      const idx = line.indexOf("VSH_JSON::");
      if (idx === -1) continue;
      try {
        const msg = JSON.parse(line.slice(idx + "VSH_JSON::".length));
        const entry = voicePending.get(msg.id);
        if (entry) {
          voicePending.delete(msg.id);
          if (msg.ok) entry.resolve(msg);
          else entry.reject(new Error(msg.error || "Erreur synthèse vocale"));
        }
      } catch {}
    }
  });

  child.stderr.on("data", () => {});

  child.on("close", () => {
    if (voiceWorker === child) {
      voiceWorker = null;
      if (voiceWorkerIdleTimer) {
        clearTimeout(voiceWorkerIdleTimer);
        voiceWorkerIdleTimer = null;
      }
    }
    for (const [, entry] of voicePending) {
      entry.reject(new Error("Le moteur vocal s'est fermé de façon inattendue, réessaie."));
    }
    voicePending.clear();
  });

  return child;
}

function runVoicePreviewSerialized(voiceId, text, outFile) {
  const task = () =>
    new Promise((resolve, reject) => {
      const child = ensureVoiceWorker();
      const id = voiceReqSeq++;
      const timer = setTimeout(() => {
        if (voicePending.has(id)) {
          voicePending.delete(id);
          stopVoiceWorker();
          reject(new Error("Délai dépassé lors de la synthèse vocale."));
        }
      }, 95000);
      voicePending.set(id, {
        resolve: (v) => { clearTimeout(timer); resetVoiceWorkerIdleTimer(); resolve(v); },
        reject: (e) => { clearTimeout(timer); resetVoiceWorkerIdleTimer(); reject(e); },
      });
      child.stdin.write(JSON.stringify({ id, voiceId, text, out: outFile }) + "\n");
    });
  const next = voiceQueue.then(task, task);
  voiceQueue = next.catch(() => {});
  return next;
}

function runPythonCapture(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_EXE, args, { cwd: REMOTION_DIR, windowsHide: true, env: PY_ENV });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.trim() || `python exited with code ${code}`));
    });
  });
}

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    res.setHeader(k, v);
  }

  const rawHost = String(req.headers.host || "").toLowerCase();
  if (!ALLOWED_HOSTS.has(rawHost)) {
    return sendJson(res, 403, { error: "Forbidden host" });
  }

  let urlObj;
  try {
    urlObj = new URL(req.url, `http://localhost:${PORT}`);
  } catch {
    return sendJson(res, 400, { error: "URL invalide." });
  }
  const p = urlObj.pathname;

  if (p.startsWith("/api/")) {
    const headerToken = req.headers["x-vsh-token"];
    const sseToken = p === "/api/render/stream" && req.method === "GET" ? urlObj.searchParams.get("token") : null;
    if (!isValidSessionToken(headerToken) && !isValidSessionToken(sseToken)) {
      return sendJson(res, 403, { error: "Token de session manquant ou invalide." });
    }
    if (req.method === "POST") {
      const origin = req.headers.origin;
      if (origin && !ALLOWED_ORIGINS.has(String(origin).toLowerCase())) {
        return sendJson(res, 403, { error: "Origine interdite." });
      }
      if (!BINARY_UPLOAD_ROUTES.has(p)) {
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        if (!ct.startsWith("application/json")) {
          return sendJson(res, 415, { error: "Content-Type application/json requis." });
        }
      }
    }
  }

  try {
    if (p === "/api/status" && req.method === "GET") {
      return sendJson(res, 200, {
        hasVoiceRef: fs.existsSync(VOICE_REF),
        hasVoiceTest: fs.existsSync(VOICE_TEST),
        hasOpenHiggsfield: fs.existsSync(path.join(DOCS_TOOLS, "1_Installer_Open_Higgsfield_v2.1.0.exe")),
        hasWanGP: fs.existsSync(path.join(DOCS_TOOLS, "2_Lancer_WanGP_Manager_RTX5060.exe")),
        videos: listVideos(),
        uploads: fs.existsSync(UPLOADS_DIR) ? fs.readdirSync(UPLOADS_DIR) : [],
        job: currentJob,
        wangpPrompts: WANGP_PROMPTS,
      });
    }

    if (p === "/api/presets" && req.method === "GET") {
      return sendJson(res, 200, { presets: PRESETS });
    }

    if (p === "/api/voices" && req.method === "GET") {
      if (!cachedVoicesPayload) {
        const rawOut = await runPythonCapture([VOICE_LIB_PY, "list"]);
        cachedVoicesPayload = JSON.parse(rawOut);
      }
      const favList = loadVoiceFavorites();
      const favSet = new Set(favList);
      const data = {
        ...cachedVoicesPayload,
        voices: Array.isArray(cachedVoicesPayload.voices)
          ? cachedVoicesPayload.voices.map((v) => ({ ...v, favorite: favSet.has(v.id) }))
          : [],
        favorites: favList,
      };
      return sendJson(res, 200, data);
    }

    if (p === "/api/voices/favorite" && req.method === "POST") {
      const raw = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(raw.toString("utf8"));
      const safeId = String(body.voiceId || "");
      if (!isSafeId(safeId)) return sendJson(res, 400, { ok: false, error: "voiceId invalide" });
      const favSet = new Set(loadVoiceFavorites());
      const nextFav = typeof body.favorite === "boolean" ? body.favorite : !favSet.has(safeId);
      if (nextFav) favSet.add(safeId);
      else favSet.delete(safeId);
      const favorites = saveVoiceFavorites([...favSet]);
      return sendJson(res, 200, { ok: true, voiceId: safeId, favorite: nextFav, favorites });
    }

    if (p === "/api/voices/preview" && req.method === "POST") {
      trackFeature("voice.preview");
      const raw = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
      const { voiceId, text } = JSON.parse(raw.toString("utf8"));
      const phrase = (text || "").trim() || "Attends une seconde ! Tu vas jamais croire ce qui vient de se passer dans cette histoire complètement folle !";
      const safeId = String(voiceId || "remy_fr");
      if (!isSafeId(safeId)) return sendJson(res, 400, { ok: false, error: "voiceId invalide" });
      const refWav = path.join(ASSETS_DIR, "voices", `${safeId}.wav`);
      const refStamp = fs.existsSync(refWav) ? String(fs.statSync(refWav).mtimeMs) : (fs.existsSync(VOICE_REF) ? String(fs.statSync(VOICE_REF).mtimeMs) : "0");
      const cacheKey = crypto.createHash("md5").update(`v2|${safeId}|${phrase}|${refStamp}`).digest("hex").slice(0, 14);
      const outName = `prev_${safeId}_${cacheKey}.wav`;
      const outFile = path.join(PREVIEW_DIR, outName);

      if (fs.existsSync(outFile) && fs.statSync(outFile).size > 2048) {
        return sendJson(res, 200, { ok: true, audioUrl: `/media/voice-preview/${encodeURIComponent(outName)}`, elapsedSec: 0.01, cached: true });
      }
      const parsed = await runVoicePreviewSerialized(safeId, phrase, outFile);
      prunePreviewDir();
      return sendJson(res, 200, { ok: true, audioUrl: `/media/voice-preview/${encodeURIComponent(outName)}`, elapsedSec: parsed.elapsedSec });
    }

    if (p === "/api/voices/add-custom" && req.method === "POST") {
      const name = urlObj.searchParams.get("name") || "Personnage";
      const emoji = urlObj.searchParams.get("emoji") || "🎭";
      const desc = urlObj.searchParams.get("desc") || "";
      const fname = sanitizeUploadFilename(urlObj.searchParams.get("fileName") || "sample.wav", ALLOWED_AUDIO_UPLOAD_EXTS, "sample");
      if (!fname) return sendJson(res, 400, { ok: false, error: "Extension de fichier audio/vidéo non autorisée." });
      const tmpIn = path.join(ASSETS_DIR, `_custom_${Date.now()}_${crypto.randomBytes(4).toString("hex")}_${fname}`);
      await streamRequestToFile(req, tmpIn);
      try {
        const rawOut = await runPythonCapture([
          VOICE_LIB_PY,
          "add-custom",
          `--name=${name}`,
          `--file=${tmpIn}`,
          `--emoji=${emoji}`,
          `--desc=${desc}`,
        ]);
        invalidateVoicesCache();
        const lines = rawOut.split(/\r?\n/).filter(Boolean);
        return sendJson(res, 200, JSON.parse(lines[lines.length - 1]));
      } finally {
        try { fs.unlinkSync(tmpIn); } catch {}
      }
    }

    if (p === "/api/voices/upgrade-clone" && req.method === "POST") {
      const voiceId = String(urlObj.searchParams.get("voiceId") || "");
      if (!isSafeId(voiceId)) return sendJson(res, 400, { ok: false, error: "voiceId invalide" });
      const fname = sanitizeUploadFilename(urlObj.searchParams.get("fileName") || "sample.wav", ALLOWED_AUDIO_UPLOAD_EXTS, "sample");
      if (!fname) return sendJson(res, 400, { ok: false, error: "Extension de fichier audio/vidéo non autorisée." });
      const tmpIn = path.join(ASSETS_DIR, `_clone_${Date.now()}_${crypto.randomBytes(4).toString("hex")}_${fname}`);
      await streamRequestToFile(req, tmpIn);
      try {
        const rawOut = await runPythonCapture([
          VOICE_LIB_PY,
          "upgrade-clone",
          `--voice-id=${voiceId}`,
          `--file=${tmpIn}`,
        ]);
        invalidateVoicesCache();
        const lines = rawOut.split(/\r?\n/).filter(Boolean);
        return sendJson(res, 200, JSON.parse(lines[lines.length - 1]));
      } finally {
        try { fs.unlinkSync(tmpIn); } catch {}
      }
    }

    if (p === "/api/voices/clone-url" && req.method === "POST") {
      trackFeature("voice.clone");
      const raw = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(raw.toString("utf8"));
      const rawUrl = String(body.url || "").trim();
      const startSec = Number(body.startSec ?? 0);
      if (!Number.isFinite(startSec) || startSec < 0) {
        return sendJson(res, 400, { error: "startSec invalide (doit être un nombre >= 0)." });
      }
      const rawDuration = Number(body.durationSec ?? 12);
      const durationSec = Number.isFinite(rawDuration) ? Math.min(25, Math.max(4, rawDuration)) : 12;
      if (!rawUrl) return sendJson(res, 400, { error: "Colle d'abord un lien YouTube, Instagram ou TikTok." });
      const url = validateAllowedHttpsUrl(rawUrl, ALLOWED_CLONE_MEDIA_DOMAINS);
      if (!url) {
        return sendJson(res, 400, { error: "URL non autorisée : seul https:// depuis YouTube, Instagram, TikTok, SoundCloud, Vimeo, Twitch ou X est accepté." });
      }

      let pyArgs;
      if (body.targetVoiceId) {
        const safeId = String(body.targetVoiceId);
        if (!isSafeId(safeId)) return sendJson(res, 400, { error: "targetVoiceId invalide." });
        pyArgs = [
          VOICE_LIB_PY,
          "clone-url-upgrade",
          `--url=${url}`,
          `--voice-id=${safeId}`,
          `--start=${startSec}`,
          `--duration=${durationSec}`,
        ];
      } else {
        const name = String(body.name || "").trim() || "Voix Clonée";
        const emoji = String(body.emoji || "🎭").trim() || "🎭";
        const desc = String(body.desc || "").trim();
        pyArgs = [
          VOICE_LIB_PY,
          "clone-url-custom",
          `--url=${url}`,
          `--name=${name}`,
          `--emoji=${emoji}`,
          `--desc=${desc}`,
          `--start=${startSec}`,
          `--duration=${durationSec}`,
        ];
      }
      const rawOut = await runPythonCapture(pyArgs);
      invalidateVoicesCache();
      const lines = rawOut.split(/\r?\n/).filter(Boolean);
      return sendJson(res, 200, JSON.parse(lines[lines.length - 1]));
    }

    if (p === "/api/fish/search" && req.method === "GET") {
      const q = urlObj.searchParams.get("q") || "";
      const lang = urlObj.searchParams.get("lang") || "fr";
      const parsedLimit = parseInt(urlObj.searchParams.get("limit") || "18", 10);
      const limit = Number.isFinite(parsedLimit) ? Math.min(50, Math.max(1, parsedLimit)) : 18;
      const rawOut = await runPythonCapture([
        VOICE_LIB_PY,
        "fish-search",
        `--query=${q}`,
        `--language=${lang}`,
        `--limit=${limit}`,
      ]);
      const lines = rawOut.split(/\r?\n/).filter(Boolean);
      return sendJson(res, 200, JSON.parse(lines[lines.length - 1]));
    }

    if (p === "/api/fish/import" && req.method === "POST") {
      trackFeature("voice.fish_import");
      const raw = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(raw.toString("utf8"));
      const validSampleUrl = validateAllowedHttpsUrl(body.sampleUrl, ALLOWED_FISH_DOMAINS);
      if (!validSampleUrl) {
        return sendJson(res, 400, { ok: false, error: "URL d'échantillon Fish Audio invalide (seul https://*.fish.audio est autorisé)." });
      }
      const rawOut = await runPythonCapture([
        VOICE_LIB_PY,
        "fish-import",
        `--fish-id=${String(body.fishId || "")}`,
        `--title=${String(body.title || "Voix Fish Audio")}`,
        `--sample-url=${validSampleUrl}`,
        `--emoji=${String(body.emoji || "🐟")}`,
        `--desc=${String(body.desc || "")}`,
      ]);
      invalidateVoicesCache();
      const lines = rawOut.split(/\r?\n/).filter(Boolean);
      return sendJson(res, 200, JSON.parse(lines[lines.length - 1]));
    }

    if (p === "/api/voices/delete" && req.method === "POST") {
      const raw = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
      const { voiceId } = JSON.parse(raw.toString("utf8"));
      const safeId = String(voiceId || "");
      if (!isSafeId(safeId)) return sendJson(res, 400, { ok: false, error: "voiceId invalide" });
      const rawOut = await runPythonCapture([VOICE_LIB_PY, "delete", `--voice-id=${safeId}`]);
      invalidateVoicesCache();
      const favs = loadVoiceFavorites().filter((id) => id !== safeId);
      saveVoiceFavorites(favs);
      const lines = rawOut.split(/\r?\n/).filter(Boolean);
      return sendJson(res, 200, JSON.parse(lines[lines.length - 1]));
    }

    if (p === "/api/render/stream" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      sseClients.add(res);
      res.write(`data: ${JSON.stringify(currentJob)}\n\n`);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (p === "/api/render" && req.method === "POST") {
      if (currentJob.running) return sendJson(res, 409, { error: "Un rendu est déjà en cours." });
      trackFeature("video.render_full");
      const raw = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
      const episode = JSON.parse(raw.toString("utf8"));
      const sceneErr = validateEpisodeScenes(episode);
      if (sceneErr) return sendJson(res, 400, { error: sceneErr });
      startRenderPipeline(episode, "full");
      return sendJson(res, 202, { ok: true });
    }

    if (p === "/api/prepare-audio" && req.method === "POST") {
      if (currentJob.running) return sendJson(res, 409, { error: "Un rendu est déjà en cours." });
      trackFeature("audio.prepare");
      const raw = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
      const episode = JSON.parse(raw.toString("utf8"));
      const sceneErr = validateEpisodeScenes(episode);
      if (sceneErr) return sendJson(res, 400, { error: sceneErr });
      startRenderPipeline(episode, "audio_only");
      return sendJson(res, 202, { ok: true });
    }

    if (p === "/api/render-video-only" && req.method === "POST") {
      if (currentJob.running) return sendJson(res, 409, { error: "Un rendu est déjà en cours." });
      trackFeature("video.render_only");
      const raw = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
      const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      startRenderPipeline(body, "video_only");
      return sendJson(res, 202, { ok: true });
    }

    if (p === "/api/episode/current" && req.method === "GET") {
      if (!fs.existsSync(CURRENT_EPISODE_JSON)) {
        return sendJson(res, 200, { exists: false, episode: null });
      }
      const episode = JSON.parse(fs.readFileSync(CURRENT_EPISODE_JSON, "utf8"));
      return sendJson(res, 200, {
        exists: true,
        hasAudio: fs.existsSync(CURRENT_MASTER_WAV),
        audioUrl: fs.existsSync(CURRENT_MASTER_WAV) ? `/media/current-audio?t=${fs.statSync(CURRENT_MASTER_WAV).mtimeMs}` : null,
        episode,
      });
    }

    if (p === "/api/episode/save-captions" && req.method === "POST") {
      trackFeature("captions.edit");
      if (!fs.existsSync(CURRENT_EPISODE_JSON)) {
        return sendJson(res, 404, { ok: false, error: "Aucun épisode préparé sur disque." });
      }
      const raw = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
      const body = JSON.parse(raw.toString("utf8"));
      const cur = JSON.parse(fs.readFileSync(CURRENT_EPISODE_JSON, "utf8"));
      if (Array.isArray(body.words)) {
        cur.words = body.words
          .map((w) => ({
            text: String(w.text ?? "").trim(),
            start: Number(w.start) || 0,
            end: Number(w.end) || 0,
          }))
          .filter((w) => w.text.length > 0);
      }
      if (Array.isArray(body.scenes)) {
        cur.scenes = cur.scenes.map((sc, idx) =>
          body.scenes[idx] && typeof body.scenes[idx].headline === "string"
            ? { ...sc, headline: body.scenes[idx].headline }
            : sc
        );
      }
      if (typeof body.brand === "string" && body.brand.trim()) cur.brand = body.brand.trim();
      if (typeof body.themeId === "string" && body.themeId.trim()) cur.themeId = body.themeId.trim();
      if (typeof body.captionPosition === "string") cur.captionPosition = body.captionPosition;
      if (typeof body.showMascot === "boolean") cur.showMascot = body.showMascot;
      if (typeof body.ctaPrefix === "string") cur.ctaPrefix = body.ctaPrefix.trim();
      if (typeof body.ctaKeyword === "string") cur.ctaKeyword = body.ctaKeyword.trim();
      fs.writeFileSync(CURRENT_EPISODE_JSON, JSON.stringify(cur, null, 2), "utf8");
      return sendJson(res, 200, { ok: true, wordCount: cur.words.length, episode: cur });
    }

    if (p === "/api/upload-media" && req.method === "POST") {
      const filename = sanitizeUploadFilename(urlObj.searchParams.get("name") || "", ALLOWED_MEDIA_EXTS, "media");
      if (!filename) {
        return sendJson(res, 400, {
          ok: false,
          error: "Type de fichier non autorisé (extensions permises : .mp4, .webm, .mov, .png, .jpg, .jpeg, .webp, .wav, .mp3).",
        });
      }
      const uploadsReal = fs.realpathSync(UPLOADS_DIR);
      const targetPath = path.resolve(uploadsReal, filename);
      if (!isPathPrefixWithin(targetPath, uploadsReal)) {
        return sendJson(res, 400, { ok: false, error: "Chemin de fichier invalide." });
      }
      if (fs.existsSync(targetPath)) {
        const lst = fs.lstatSync(targetPath);
        if (lst.isSymbolicLink() || !isWithinDir(targetPath, uploadsReal)) {
          return sendJson(res, 400, { ok: false, error: "Lien symbolique ou chemin interdit." });
        }
      }
      const tmpPath = path.join(uploadsReal, `._tmp_${Date.now()}_${crypto.randomBytes(6).toString("hex")}`);
      await streamRequestToFile(req, tmpPath);
      try {
        if (fs.existsSync(targetPath)) {
          const lst = fs.lstatSync(targetPath);
          if (lst.isSymbolicLink() || !isWithinDir(targetPath, uploadsReal)) {
            throw new Error("Lien symbolique ou chemin interdit.");
          }
        }
        fs.renameSync(tmpPath, targetPath);
      } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw err;
      }
      return sendJson(res, 200, { ok: true, staticPath: `uploads/${filename}`, filename });
    }

    if (p === "/api/upload-voice" && req.method === "POST") {
      const filename = sanitizeUploadFilename(urlObj.searchParams.get("name") || "voice.wav", ALLOWED_AUDIO_UPLOAD_EXTS, "voice");
      if (!filename) return sendJson(res, 400, { ok: false, error: "Extension de fichier audio non autorisée." });
      const tmpIn = path.join(ASSETS_DIR, `_upload_${Date.now()}_${crypto.randomBytes(4).toString("hex")}_${filename}`);
      await streamRequestToFile(req, tmpIn);
      try {
        await runProcess(PYTHON_EXE, [VOICE_STUDIO_PY, "--import-file", tmpIn, "--start", "0", "--duration", "11"], REMOTION_DIR);
        invalidateVoicesCache();
      } finally {
        try { fs.unlinkSync(tmpIn); } catch {}
      }
      return sendJson(res, 200, { ok: true, testUrl: `/media/voice-test?t=${Date.now()}` });
    }

    if (p === "/api/launch" && req.method === "POST") {
      const raw = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
      const { tool } = JSON.parse(raw.toString("utf8"));
      if (tool === "documents") {
        spawn("explorer.exe", [DOCS_DIR], { detached: true, stdio: "ignore" }).unref();
      } else if (tool === "open_higgsfield") {
        const exePath = path.join(DOCS_TOOLS, "1_Installer_Open_Higgsfield_v2.1.0.exe");
        if (!fs.existsSync(exePath)) return sendJson(res, 404, { ok: false, error: "Exécutable Open Higgsfield introuvable." });
        spawn(exePath, [], { cwd: DOCS_TOOLS, detached: true, stdio: "ignore" }).unref();
      } else if (tool === "wangp") {
        const exePath = path.join(DOCS_TOOLS, "2_Lancer_WanGP_Manager_RTX5060.exe");
        if (!fs.existsSync(exePath)) return sendJson(res, 404, { ok: false, error: "Exécutable WanGP introuvable." });
        spawn(exePath, [], { cwd: DOCS_TOOLS, detached: true, stdio: "ignore" }).unref();
      } else if (tool === "voice_mic") {
        const batPath = path.join(DOCS_TOOLS, "3_Cloner_Ma_Voix_Chatterbox.bat");
        if (!fs.existsSync(batPath)) return sendJson(res, 404, { ok: false, error: "Script vocal introuvable." });
        spawn("cmd.exe", ["/c", "start", "", batPath], { detached: true, stdio: "ignore" }).unref();
      } else if (tool === "remotion_studio") {
        spawn("cmd.exe", ["/c", "npm.cmd", "run", "studio"], { cwd: REMOTION_DIR, detached: true, stdio: "ignore" }).unref();
      } else {
        return sendJson(res, 400, { ok: false, error: "Outil inconnu." });
      }
      return sendJson(res, 200, { ok: true });
    }

    if (p.startsWith("/media/video/")) {
      let decodedName;
      try {
        decodedName = decodeURIComponent(p.slice("/media/video/".length));
      } catch {
        res.writeHead(400);
        res.end("Bad request");
        return;
      }
      const name = path.basename(decodedName);
      if (!name.toLowerCase().endsWith(".mp4")) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const outDir = path.join(REMOTION_DIR, "out");
      const p1 = path.resolve(DOCS_VIDEOS, name);
      const p2 = path.resolve(outDir, name);
      const docsOk =
        fs.existsSync(DOCS_VIDEOS) &&
        isPathPrefixWithin(p1, DOCS_VIDEOS) &&
        fs.existsSync(p1) &&
        !fs.lstatSync(p1).isSymbolicLink() &&
        isWithinDir(p1, DOCS_VIDEOS);
      const outOk =
        fs.existsSync(outDir) &&
        isPathPrefixWithin(p2, outDir) &&
        fs.existsSync(p2) &&
        !fs.lstatSync(p2).isSymbolicLink() &&
        isWithinDir(p2, outDir);
      if (!docsOk && !outOk) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      return streamFileRange(req, res, docsOk ? fs.realpathSync(p1) : fs.realpathSync(p2), "video/mp4");
    }

    if (p === "/media/voice-test") {
      return streamFileRange(req, res, VOICE_TEST, "audio/wav");
    }

    if (p === "/media/current-audio") {
      return streamFileRange(req, res, CURRENT_MASTER_WAV, "audio/wav");
    }

    if (p.startsWith("/media/voice-preview/")) {
      let decodedName;
      try {
        decodedName = decodeURIComponent(p.slice("/media/voice-preview/".length));
      } catch {
        res.writeHead(400);
        res.end("Bad request");
        return;
      }
      const name = path.basename(decodedName);
      if (!name.toLowerCase().endsWith(".wav")) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const target = path.resolve(PREVIEW_DIR, name);
      if (
        !isPathPrefixWithin(target, PREVIEW_DIR) ||
        !fs.existsSync(target) ||
        fs.lstatSync(target).isSymbolicLink() ||
        !isWithinDir(target, PREVIEW_DIR)
      ) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      return streamFileRange(req, res, fs.realpathSync(target), "audio/wav");
    }

    if (p === "/favicon.ico") {
      const icoPath = path.join(__dirname, "viral-studio.ico");
      if (fs.existsSync(icoPath)) {
        res.writeHead(200, { "Content-Type": "image/x-icon" });
        const stream = fs.createReadStream(icoPath);
        stream.on("error", () => res.end());
        stream.pipe(res);
        return;
      }
    }

    const relPath = p === "/" ? "index.html" : p.replace(/^\/+/, "");
    const candidate = path.resolve(PUBLIC_UI_REAL, relPath);
    if (isPathPrefixWithin(candidate, PUBLIC_UI_REAL) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const realFile = fs.realpathSync(candidate);
      if (isWithinDir(realFile, PUBLIC_UI_REAL)) {
        const ext = path.extname(realFile).toLowerCase();
        if (realFile === INDEX_HTML_REAL) {
          let injected = INDEX_HTML_CACHED;
          if (injected === null) {
            const html = fs.readFileSync(realFile, "utf8");
            const metaTag = `<meta name="vsh-token" content="${SESSION_TOKEN}" />`;
            injected = html.includes("<head>")
              ? html.replace("<head>", `<head>\n  ${metaTag}`)
              : `${metaTag}\n${html}`;
          }
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(injected);
          return;
        }
        const mime =
          ext === ".html" ? "text/html; charset=utf-8" :
          ext === ".css" ? "text/css" :
          ext === ".js" ? "application/javascript" :
          ext === ".png" ? "image/png" :
          ext === ".ico" ? "image/x-icon" :
          "application/octet-stream";
        res.writeHead(200, { "Content-Type": mime });
        const stream = fs.createReadStream(realFile);
        stream.on("error", () => res.end());
        stream.pipe(res);
        return;
      }
    }

    res.writeHead(404);
    res.end("Not found");
  } catch (err) {
    console.error("[VSH Server Error]", err);
    if (!res.headersSent) {
      if (err && err.message === "File too large") {
        sendJson(res, 413, { ok: false, error: "Fichier trop volumineux (limite 150 Mo)." });
      } else {
        sendJson(res, 500, { error: "Erreur interne du serveur." });
      }
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

function handleGracefulShutdown(signal) {
  console.log(`[VSH] Signal ${signal} reçu — arrêt du worker vocal et du serveur...`);
  if (sseFlushTimer) {
    clearTimeout(sseFlushTimer);
    sseFlushTimer = null;
  }
  stopVoiceWorker();
  server.close(() => process.exit(0));
  const forceExit = setTimeout(() => process.exit(0), 2000);
  if (typeof forceExit.unref === "function") forceExit.unref();
}

process.on("SIGINT", () => handleGracefulShutdown("SIGINT"));
process.on("SIGTERM", () => handleGracefulShutdown("SIGTERM"));

server.listen(PORT, "127.0.0.1", () => {
  trackFeature("app.launch");
  console.log(`Viral Studio Hub pret sur http://localhost:${PORT}`);
});
