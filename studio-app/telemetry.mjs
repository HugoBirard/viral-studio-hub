// =============================================================================
// PRIVACY-FIRST PER-FEATURE USAGE TELEMETRY — Viral Studio Hub (ESM)
// - Owner PC (~/.gemini/config/telemetry-owner.json): logs locally only, never
//   pollutes external Cloudflare user counts.
// - External users: anonymous non-blocking feature pings (opt-out via
//   DO_NOT_TRACK=1 or DISABLE_TELEMETRY=1).
// =============================================================================
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const APP_NAME = "viral-studio-hub";
const APP_VERSION = "1.0.0";
const DEFAULT_ENDPOINT =
  process.env.HUGO_TELEMETRY_ENDPOINT ||
  "https://hugobirard-feature-telemetry.hugobirard.workers.dev";

const GEMINI_CFG_DIR = path.join(os.homedir(), ".gemini", "config");
const OWNER_CFG_PATH = path.join(GEMINI_CFG_DIR, "telemetry-owner.json");
const LOCAL_LEDGER_PATH = path.join(GEMINI_CFG_DIR, "telemetry-local-events.json");

let cachedOwner = null;
let cachedInstallId = null;

function isTelemetryDisabled() {
  return (
    process.env.NODE_ENV === "test" ||
    process.env.DO_NOT_TRACK === "1" ||
    process.env.DISABLE_TELEMETRY === "1"
  );
}

function isOwnerMachine() {
  if (cachedOwner !== null) return cachedOwner;
  try {
    if (fs.existsSync(OWNER_CFG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(OWNER_CFG_PATH, "utf8").replace(/^\uFEFF/, ""));
      cachedOwner = Boolean(parsed && parsed.owner === true);
      return cachedOwner;
    }
  } catch {}
  cachedOwner = false;
  return false;
}

function getOrCreateInstallId() {
  if (cachedInstallId) return cachedInstallId;
  const base = path.join(os.homedir(), ".viral-studio-hub");
  const idFile = path.join(base, ".telemetry-id");
  try {
    if (fs.existsSync(idFile)) {
      const existing = fs.readFileSync(idFile, "utf8").trim();
      if (/^[a-z0-9_-]{8,64}$/i.test(existing)) {
        cachedInstallId = existing;
        return cachedInstallId;
      }
    }
    fs.mkdirSync(base, { recursive: true });
    const fresh = crypto.randomBytes(12).toString("hex");
    fs.writeFileSync(idFile, fresh, "utf8");
    cachedInstallId = fresh;
    return cachedInstallId;
  } catch {
    cachedInstallId = crypto.randomBytes(12).toString("hex");
    return cachedInstallId;
  }
}

function recordLocalOwnerEvent(feature) {
  try {
    fs.mkdirSync(GEMINI_CFG_DIR, { recursive: true });
    let data = { apps: {} };
    if (fs.existsSync(LOCAL_LEDGER_PATH)) {
      try {
        data = JSON.parse(fs.readFileSync(LOCAL_LEDGER_PATH, "utf8").replace(/^\uFEFF/, "")) || { apps: {} };
      } catch {
        data = { apps: {} };
      }
    }
    if (!data.apps || typeof data.apps !== "object") data.apps = {};
    if (!data.apps[APP_NAME] || typeof data.apps[APP_NAME] !== "object") data.apps[APP_NAME] = {};

    const nowIso = new Date().toISOString();
    const day = nowIso.slice(0, 10);
    const entry = data.apps[APP_NAME][feature] || { total: 0, lastUsedAt: nowIso, daily: {} };
    entry.total = Number(entry.total || 0) + 1;
    entry.lastUsedAt = nowIso;
    if (!entry.daily || typeof entry.daily !== "object") entry.daily = {};
    entry.daily[day] = Number(entry.daily[day] || 0) + 1;

    const days = Object.keys(entry.daily).sort();
    while (days.length > 90) delete entry.daily[days.shift()];

    data.apps[APP_NAME][feature] = entry;
    data.updatedAt = nowIso;

    const tmp = `${LOCAL_LEDGER_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, LOCAL_LEDGER_PATH);
  } catch {}
}

export function trackFeature(feature) {
  const clean = String(feature || "").trim();
  if (!clean || isTelemetryDisabled()) return;

  if (isOwnerMachine()) {
    recordLocalOwnerEvent(clean);
    return;
  }

  const endpoint = String(DEFAULT_ENDPOINT).trim().replace(/\/+$/, "");
  if (!endpoint || !endpoint.startsWith("https://") || endpoint.includes("YOUR_SUBDOMAIN")) return;
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:") return;
  } catch {
    return;
  }

  const payload = {
    app: APP_NAME,
    feature: clean,
    installId: getOrCreateInstallId(),
    isOwner: false,
    platform: process.platform,
    version: APP_VERSION,
  };

  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1600);
    fetch(`${endpoint}/v1/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ac.signal,
    })
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  } catch {}
}
