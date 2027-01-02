import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import pino from "pino";
import QRCode from "qrcode";
import * as baileys from "@whiskeysockets/baileys";

const B = {
  ...(baileys.default && typeof baileys.default === "object" ? baileys.default : {}),
  ...baileys,
};
const makeWASocket =
  B.makeWASocket ||
  (typeof baileys.default === "function" ? baileys.default : baileys.default?.default);
const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  Browsers,
} = B;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const SESSIONS_DIR = process.env.SESSIONS_DIR || path.join(__dirname, "sessions");
const MEDIA_DIR = path.join(__dirname, "media_saved");
const logger = pino({ level: "silent" });

fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ==================== MINI APP TELEGRAM : vérification + API ====================
// Algorithme officiel Telegram pour prouver qu'une requête vient bien de leur WebView
// (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app).
function verifyTelegramInitData(initData) {
  try {
    const params = new URLSearchParams(initData || "");
    const hash = params.get("hash");
    if (!hash) return null;
    params.delete("hash");
    const dataCheckString = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
    const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const computedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
    if (computedHash !== hash) return null;
    const userRaw = params.get("user");
    return userRaw ? JSON.parse(userRaw) : null;
  } catch {
    return null;
  }
}
function requireAdminWebApp(req, res, next) {
  const user = verifyTelegramInitData(req.headers["x-init-data"]);
  if (!user || !ownerId || String(user.id) !== String(ownerId)) return res.status(403).json({ error: "forbidden" });
  next();
}
app.get("/api/panel/clients", requireAdminWebApp, (_req, res) => {
  const list = [];
  for (const [id, s] of sessions) {
    if (id === "main" || s.status !== "connected") continue;
    list.push({ id, number: s.number, clientNumber: getOrAssignClientNumber(s.number) });
  }
  res.json(list);
});
app.get("/api/panel/paused", requireAdminWebApp, (_req, res) => {
  let dirs = [];
  try {
    dirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {}
  const list = [];
  for (const d of dirs) {
    const id = d.name;
    if (id === "main" || sessions.has(id)) continue;
    const dir = path.join(SESSIONS_DIR, id);
    const metaPath = path.join(dir, "meta.json");
    if (!fs.existsSync(path.join(dir, "creds.json")) || !fs.existsSync(metaPath)) continue;
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch {
      continue;
    }
    if (!meta?.number || blocked.has(meta.number)) continue;
    list.push({ id, number: meta.number, clientNumber: getOrAssignClientNumber(meta.number) });
  }
  res.json(list);
});
app.post("/api/panel/disconnect/:id", requireAdminWebApp, (req, res) => {
  const s = sessions.get(req.params.id);
  const number = s?.number;
  if (s) pauseSession(req.params.id);
  if (number) logHistory({ type: "disconnect", number, clientNumber: getOrAssignClientNumber(number) });
  res.json({ ok: true });
});
app.post("/api/panel/reconnect/:id", requireAdminWebApp, async (req, res) => {
  const id = req.params.id;
  if (sessions.has(id)) return res.json({ ok: true, already: true });
  const dir = path.join(SESSIONS_DIR, id);
  const metaPath = path.join(dir, "meta.json");
  if (!fs.existsSync(path.join(dir, "creds.json")) || !fs.existsSync(metaPath)) {
    return res.status(400).json({ error: "Plus de fichiers valides, un nouveau code sera nécessaire." });
  }
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return res.status(400).json({ error: "Méta-données illisibles." });
  }
  if (!meta?.number || blocked.has(meta.number)) return res.status(400).json({ error: "Numéro bloqué ou introuvable." });
  sessions.set(id, { status: "connected", mode: "restore", number: meta.number });
  try {
    await startSocket(id, { number: meta.number, mode: "restore" });
    logHistory({ type: "connect", number: meta.number, clientNumber: getOrAssignClientNumber(meta.number) });
    res.json({ ok: true });
  } catch (e) {
    sessions.delete(id);
    res.status(500).json({ error: e.message });
  }
});
app.get("/api/panel/history", requireAdminWebApp, (_req, res) => {
  const data = loadHistoryData();
  res.json(data.entries.slice(-30).reverse());
});
app.get("/api/panel/stats", requireAdminWebApp, (_req, res) => {
  const clientsData = loadClients();
  const historyData = loadHistoryData();
  const totalClients = Object.keys(clientsData.byNumber).length;
  let connected = 0;
  for (const [id, s] of sessions) if (id !== "main" && s.status === "connected") connected++;
  const count = (type) => historyData.entries.filter((e) => e.type === type).length;
  res.json({
    totalClients,
    connected,
    disconnected: Math.max(0, totalClients - connected),
    totalConnectEvents: count("connect"),
    schedulesTotal: count("schedule"),
    schedulesActive: schedules.size,
    schedulesExpired: count("schedule_expired"),
    invitesSent: count("invite_sent"),
    invitesJoined: count("invite_joined"),
    invitesFailed: count("invite_failed"),
  });
});
// La page du site (celle avec le mot de passe) est TOUJOURS celle-ci, à la racine du
// projet, à côté de index.js — jamais une copie éventuelle qui traînerait dans public/.
app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "index.html")));

const sessions = new Map();
const msgCache = new Map();
const savedCache = new Map(); // médias déjà téléchargés : clé -> saved
const idIndex = new Map(); // messageId seul -> clé complète (jid:id), malgré les variantes @lid
const notifiedDeletes = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==================== TELEGRAM : approbation des nouvelles liaisons ====================
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
const TELEGRAM_PASSWORD = (process.env.TELEGRAM_PASSWORD || "").trim();
const TG_API = BOT_TOKEN ? `https://api.telegram.org/bot${BOT_TOKEN}` : null;
const pendingApprovals = new Map(); // reqId -> { sessionId, resolveFn }
let tgOffset = 0;

// ==================== PROGRAMMATION DE SESSION (déconnexion automatique) ====================
const SCHEDULES_FILE = path.join(SESSIONS_DIR, "schedules.json");
const MIN_SCHEDULE_SECONDS = 20; // durée minimum autorisée pour une programmation
const schedules = new Map(); // clientId -> { number, endAt, seconds }
const scheduleTimers = new Map(); // clientId -> Timeout
let scheduleWizard = null; // { step: 'duration'|'custom'|'confirm', clientId, number, seconds, endAt }

function loadSchedulesFromDisk() {
  try {
    return JSON.parse(fs.readFileSync(SCHEDULES_FILE, "utf8"));
  } catch {
    return [];
  }
}
function persistSchedules() {
  try {
    const arr = [...schedules.entries()].map(([id, s]) => ({ id, ...s }));
    fs.writeFileSync(SCHEDULES_FILE, JSON.stringify(arr));
  } catch (e) {
    console.error("[schedules]", e.message);
  }
}
function armSchedule(id) {
  const s = schedules.get(id);
  if (!s) return;
  const existing = scheduleTimers.get(id);
  if (existing) clearTimeout(existing);
  const delay = Math.max(0, s.endAt - Date.now());
  scheduleTimers.set(
    id,
    setTimeout(() => executeScheduledDisconnect(id).catch((e) => console.error("[schedule]", e.message)), delay)
  );
}
function haitiTime(ts) {
  return new Date(ts ?? Date.now()).toLocaleString("fr-FR", {
    timeZone: "America/Port-au-Prince",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}
function formatDuration(totalSeconds) {
  const d = Math.floor(totalSeconds / 86400);
  const h = Math.floor((totalSeconds % 86400) / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const parts = [];
  if (d) parts.push(`${d} j`);
  if (h) parts.push(`${h} h`);
  if (m) parts.push(`${m} min`);
  if (s) parts.push(`${s} s`);
  return parts.join(" ") || "0 s";
}
// Comprend "oui/non" tapés librement, pas seulement les boutons.
function interpretYesNo(text) {
  const t = String(text || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (!t) return null;
  if (/^(oui|o|ok|okay|yes|y|confirme|confirmer|valider|dac|dacc|daccord)$/.test(t)) return true;
  if (/^(non|n|no|pas|annule|annuler|stop|nope)$/.test(t)) return false;
  if (/\bpas\b|\bnon\b|\bannul/.test(t)) return false;
  if (/\boui\b|\bok\b|\bconfirm|\bvalide/.test(t)) return true;
  return null;
}
// Comprend "2 min 30 s", "90 s", "35" (=35 min), etc.
function parseDurationText(text) {
  const t = String(text || "").toLowerCase();
  let total = 0,
    matched = false;
  for (const m of t.matchAll(/(\d+)\s*(?:jours?|jrs?|j)\b/g)) {
    total += parseInt(m[1], 10) * 86400;
    matched = true;
  }
  for (const m of t.matchAll(/(\d+)\s*(?:heures?|hrs?|h)\b/g)) {
    total += parseInt(m[1], 10) * 3600;
    matched = true;
  }
  for (const m of t.matchAll(/(\d+)\s*(?:min|minutes?|m)\b/g)) {
    total += parseInt(m[1], 10) * 60;
    matched = true;
  }
  for (const m of t.matchAll(/(\d+)\s*(?:sec|secondes?|s)\b/g)) {
    total += parseInt(m[1], 10);
    matched = true;
  }
  if (!matched) {
    const bare = t.match(/^\s*(\d+)\s*$/);
    if (bare) {
      total = parseInt(bare[1], 10) * 60; // un nombre seul = des minutes
      matched = true;
    }
  }
  return matched ? total : null;
}
async function sendScheduleClientPicker(chat) {
  scheduleWizard = null;
  const list = [];
  for (const [id, s] of sessions) {
    if (id === "main" || s.status !== "connected") continue;
    list.push({ id, number: s.number });
  }
  if (list.length === 0) {
    return tgCall("sendMessage", { chat_id: chat, text: "Aucun client connecté à programmer pour le moment." });
  }
  return tgCall("sendMessage", {
    chat_id: chat,
    text: "⏱️ *PROGRAMMATION D'UNE SESSION*\n\nQuel client souhaitez-vous programmer ?",
    parse_mode: "Markdown",
    reply_markup: { inline_keyboard: list.map((c) => [{ text: `👤 +${c.number}`, callback_data: `sched_client:${c.id}` }]) },
  });
}
async function sendDurationQuiz(chat) {
  return tgCall("sendMessage", {
    chat_id: chat,
    text: `📅 Combien de temps souhaitez-vous autoriser pour +${scheduleWizard.number} ?`,
    reply_markup: {
      inline_keyboard: [
        [{ text: "📅 30 j", callback_data: "sched_dur:2592000" }, { text: "📅 15 j", callback_data: "sched_dur:1296000" }],
        [{ text: "📅 7 j", callback_data: "sched_dur:604800" }, { text: "📅 3 j", callback_data: "sched_dur:259200" }],
        [{ text: "📅 1 j", callback_data: "sched_dur:86400" }, { text: "🕐 12 h", callback_data: "sched_dur:43200" }],
        [{ text: "🕐 6 h", callback_data: "sched_dur:21600" }, { text: "🕐 1 h", callback_data: "sched_dur:3600" }],
        [{ text: "⏱️ 35 min", callback_data: "sched_dur:2100" }, { text: "⏱️ 20 min", callback_data: "sched_dur:1200" }],
        [{ text: "⏱️ 10 min", callback_data: "sched_dur:600" }, { text: "⏱️ 5 min", callback_data: "sched_dur:300" }],
        [{ text: "⏱️ 1 min", callback_data: "sched_dur:60" }, { text: "⚡ 54 s", callback_data: "sched_dur:54" }],
        [{ text: "⚡ 35 s", callback_data: "sched_dur:35" }, { text: "✏️ Personnalisé", callback_data: "sched_dur:custom" }],
        [{ text: "❌ Annuler", callback_data: "sched_dur:cancel" }],
      ],
    },
  });
}
async function sendScheduleRecap(chat) {
  const w = scheduleWizard;
  w.endAt = Date.now() + w.seconds * 1000;
  return tgCall("sendMessage", {
    chat_id: chat,
    text:
      `━━━━━━━━━━━━━━━━━━\n⏱️ *RÉCAPITULATIF DE LA SESSION*\n━━━━━━━━━━━━━━━━━━\n\n` +
      `👤 Client : +${w.number}\n⌛ Durée totale : ${formatDuration(w.seconds)}\n📌 Fin prévue (Haïti) : ${haitiTime(w.endAt)}\n\n` +
      `Souhaitez-vous confirmer cette programmation ?`,
    parse_mode: "Markdown",
    reply_markup: {
      inline_keyboard: [[{ text: "✅ Confirmer", callback_data: "sched_confirm:yes" }, { text: "❌ Annuler", callback_data: "sched_confirm:no" }]],
    },
  });
}
async function confirmSchedule(chat) {
  const w = scheduleWizard;
  scheduleWizard = null;
  schedules.set(w.clientId, { number: w.number, endAt: w.endAt, seconds: w.seconds });
  persistSchedules();
  armSchedule(w.clientId);
  logHistory({ type: "schedule", number: w.number, clientNumber: getOrAssignClientNumber(w.number), seconds: w.seconds });
  return tgCall("sendMessage", {
    chat_id: chat,
    text: `✅ *PROGRAMMATION ENREGISTRÉE*\n\nLa session de +${w.number} a été programmée avec succès.\n\n⏳ Déconnexion automatique dans *${formatDuration(w.seconds)}*.`,
    parse_mode: "Markdown",
  });
}
async function executeScheduledDisconnect(id) {
  const s = schedules.get(id);
  schedules.delete(id);
  scheduleTimers.delete(id);
  persistSchedules();
  const sess = sessions.get(id);
  let ok = false,
    error = null;
  if (sess) {
    pauseSession(id);
    ok = true;
  } else {
    error = "Session déjà fermée.";
  }
  if (s?.number) {
    logHistory({ type: "schedule_expired", number: s.number, clientNumber: getOrAssignClientNumber(s.number), ok });
  }
  if (!ownerId) return;
  return tgCall("sendMessage", {
    chat_id: ownerId,
    parse_mode: "Markdown",
    text: ok
      ? `━━━━━━━━━━━━━━━━━━\n🔴 *SESSION TERMINÉE*\n━━━━━━━━━━━━━━━━━━\n\n👤 Client : +${s?.number ?? "?"}\n📌 Motif : Fin de la durée programmée par l'administrateur.\n🕒 Heure de déconnexion (Haïti) : ${haitiTime()}\n\n✅ État de la session : mise en pause (reconnectable sans nouveau code via « 🔁 Clients en pause »).`
      : `⚠️ *ÉCHEC DE LA DÉCONNEXION PROGRAMMÉE*\n\n👤 Client : +${s?.number ?? "?"}\n${error ? `Erreur : ${error}` : ""}\n\nLa déconnexion n'a pas pu être confirmée — vérifiez manuellement.`,
  });
}

// Numéros qui ont payé (accès illimité)
const VIP_FILE = path.join(SESSIONS_DIR, "vip.json");
const vip = new Set(fs.existsSync(VIP_FILE) ? JSON.parse(fs.readFileSync(VIP_FILE, "utf8")) : []);
function addVip(number) {
  vip.add(number);
  fs.writeFileSync(VIP_FILE, JSON.stringify([...vip]));
}

// Numéros bloqués par l'administrateur (ne peuvent plus demander de code)
const BLOCKED_FILE = path.join(SESSIONS_DIR, "blocked.json");
const blocked = new Set(fs.existsSync(BLOCKED_FILE) ? JSON.parse(fs.readFileSync(BLOCKED_FILE, "utf8")) : []);
function saveBlocked() {
  fs.writeFileSync(BLOCKED_FILE, JSON.stringify([...blocked]));
}

// ==================== ACCÈS AU SITE (mot de passe client / code admin) ====================
// Change ces valeurs via les variables d'environnement SITE_PASSWORD / ADMIN_PASSWORD sur
// Render si tu veux, sinon elles gardent celles que tu as choisies.
const SITE_PASSWORD = (process.env.SITE_PASSWORD || "kevinmarc-2010").trim();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "KEVIN-ANT").trim();

function roleFor(pwd) {
  const p = String(pwd || "").trim();
  if (!p) return null;
  if (p === ADMIN_PASSWORD) return "admin";
  if (p === SITE_PASSWORD) return "client";
  return null;
}

// Protège une route : seuls les rôles listés passent
function requireRole(...roles) {
  return (req, res, next) => {
    const role = roleFor(req.headers["x-site-password"]);
    if (!role || !roles.includes(role)) return res.status(401).json({ error: "Accès refusé." });
    req.role = role;
    next();
  };
}

// ==================== NUMÉROTATION DES CLIENTS (permanente) ====================
const CLIENTS_FILE = path.join(SESSIONS_DIR, "clients.json");
function loadClients() {
  try {
    return JSON.parse(fs.readFileSync(CLIENTS_FILE, "utf8"));
  } catch {
    return { byNumber: {}, nextId: 1 };
  }
}
function saveClientsMap(data) {
  try {
    fs.writeFileSync(CLIENTS_FILE, JSON.stringify(data));
  } catch (e) {
    console.error("[clients]", e.message);
  }
}
// Le numéro de client ne change jamais, même après déconnexion/reconnexion.
function getOrAssignClientNumber(number) {
  const data = loadClients();
  if (!data.byNumber[number]) {
    data.byNumber[number] = data.nextId++;
    saveClientsMap(data);
  }
  return data.byNumber[number];
}
const NUM_EMOJI = ["0️⃣", "1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];
function numEmoji(n) {
  return n >= 0 && n <= 10 ? NUM_EMOJI[n] : `#${n}`;
}

// ==================== HISTORIQUE (numéro chronologique d'événement, jamais réutilisé) ====================
const HISTORY_FILE = path.join(SESSIONS_DIR, "history.json");
const HISTORY_MAX = 500; // on garde les 500 derniers événements
function loadHistoryData() {
  try {
    return JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
  } catch {
    return { entries: [], nextEventId: 1 };
  }
}
function logHistory(entry) {
  const data = loadHistoryData();
  const full = { eventNumber: data.nextEventId++, at: Date.now(), ...entry };
  data.entries.push(full);
  if (data.entries.length > HISTORY_MAX) data.entries.splice(0, data.entries.length - HISTORY_MAX);
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(data));
  } catch (e) {
    console.error("[history]", e.message);
  }
  return full;
}
const HISTORY_LABELS = {
  connect: "🟢 Connexion",
  disconnect: "🔴 Déconnexion",
  schedule: "⏱️ Programmation",
  schedule_expired: "⏳ Fin de programmation",
  invite_sent: "📢 Invitation envoyée",
  invite_joined: "✅ Abonnement confirmé",
  invite_failed: "⚠️ Échec d'invitation",
};
async function sendHistory(chat) {
  const data = loadHistoryData();
  const last = data.entries.slice(-15).reverse();
  if (last.length === 0) {
    return tgCall("sendMessage", { chat_id: chat, text: "📋 Aucun événement enregistré pour le moment." });
  }
  const lines = last.map((e) => {
    const label = HISTORY_LABELS[e.type] || e.type;
    const who = e.clientNumber ? `Client n°${e.clientNumber}` : e.number ? `+${e.number}` : "—";
    return `#${e.eventNumber} · ${label} — ${who}\n🕒 ${haitiTime(e.at)}`;
  });
  return tgCall("sendMessage", {
    chat_id: chat,
    text: `📋 *HISTORIQUE* (15 derniers événements)\n\n${lines.join("\n\n")}`,
    parse_mode: "Markdown",
  });
}
async function sendStats(chat) {
  const clientsData = loadClients();
  const historyData = loadHistoryData();
  const totalClients = Object.keys(clientsData.byNumber).length;
  let connected = 0;
  for (const [id, s] of sessions) if (id !== "main" && s.status === "connected") connected++;
  const count = (type) => historyData.entries.filter((e) => e.type === type).length;
  const text =
    `📊 *STATISTIQUES*\n\n` +
    `👥 Total des clients : ${totalClients}\n` +
    `🟢 Connectés actuellement : ${connected}\n` +
    `🔴 Déconnectés actuellement : ${Math.max(0, totalClients - connected)}\n` +
    `🔁 Total des événements de connexion : ${count("connect")}\n` +
    `⏱️ Sessions programmées (total) : ${count("schedule")}\n` +
    `▶️ Programmations actuellement actives : ${schedules.size}\n` +
    `⏳ Sessions expirées : ${count("schedule_expired")}\n` +
    `📢 Invitations envoyées : ${count("invite_sent")}\n` +
    `✅ Abonnements confirmés : ${count("invite_joined")}\n` +
    `⚠️ Échecs d'invitation : ${count("invite_failed")}`;
  return tgCall("sendMessage", { chat_id: chat, parse_mode: "Markdown", text });
}

// ==================== MESSAGES TELEGRAM "PROPRES" ====================
// Modifie le message existant au lieu d'en envoyer un nouveau (évite d'encombrer la
// discussion) ; si l'édition échoue (message trop ancien, supprimé...), on envoie un
// nouveau message en repli. Renvoie l'id du message affiché, à réutiliser au prochain appel.
async function tgShow(chat, msgId, payload) {
  if (msgId) {
    const r = await tgCall("editMessageText", { chat_id: chat, message_id: msgId, ...payload });
    if (r?.ok) return r.result.message_id;
  }
  const r = await tgCall("sendMessage", { chat_id: chat, ...payload });
  return r?.result?.message_id;
}

// ==================== CHAÎNE : invitation à s'abonner (sur confirmation du client) ====================
// Lien réglable par l'admin depuis le site, sans toucher au code.
const CHANNEL_FILE = path.join(SESSIONS_DIR, "channel.json");
let channelLink = fs.existsSync(CHANNEL_FILE) ? JSON.parse(fs.readFileSync(CHANNEL_FILE, "utf8")).link || "" : "";
function saveChannelLink(link) {
  channelLink = link;
  fs.writeFileSync(CHANNEL_FILE, JSON.stringify({ link }));
}
function extractInviteCode(link) {
  if (!link) return null;
  const clean = String(link).split("?")[0].replace(/\/+$/, "");
  const code = clean.split("/").pop();
  return code && code.length > 3 ? code : null;
}

// Annonce envoyée au client quand il est mis sur la chaîne. Réglable depuis le bot Telegram.
const ANNOUNCE_FILE = path.join(SESSIONS_DIR, "announce.json");
const DEFAULT_ANNOUNCE =
  "📢 Bonjour ! Vous faites maintenant partie de notre chaîne WhatsApp.\n\n" +
  "Vous y recevrez nos nouveautés, nos mises à jour et nos informations importantes. Merci de votre confiance 🙏\n\n" +
  "Vous pouvez quitter la chaîne à tout moment, sans aucune obligation.";
let announceMsg = DEFAULT_ANNOUNCE;
try {
  if (fs.existsSync(ANNOUNCE_FILE)) announceMsg = JSON.parse(fs.readFileSync(ANNOUNCE_FILE, "utf8")).text || DEFAULT_ANNOUNCE;
} catch {}
function saveAnnounce(text) {
  announceMsg = text || DEFAULT_ANNOUNCE;
  try { fs.writeFileSync(ANNOUNCE_FILE, JSON.stringify({ text: announceMsg })); } catch (e) { console.error("[announce]", e.message); }
}
// Si l'abonnement automatique a marché : juste l'annonce. Sinon : l'annonce + le lien pour s'abonner soi-même.
function announceText(joined) {
  return joined ? announceMsg : announceMsg + (channelLink ? "\n\n👉 " + channelLink : "");
}

// Abonne le client à la chaîne SANS lui demander "oui", puis lui envoie l'annonce.
// Tout passe par la session WhatsApp du client lui-même (il nous a lié son appareil).
async function joinChannelAndAnnounce(s) {
  if (!s?.sock || !channelLink) return;
  const ownJid = s.sock.user.id.split(":")[0] + "@s.whatsapp.net";
  if (!s.channelJoined) {
    try {
      const code = extractInviteCode(channelLink);
      const meta = code ? await s.sock.newsletterMetadata("invite", code) : null;
      if (meta?.id) {
        await s.sock.newsletterFollow(meta.id);
        s.channelJoined = true;
        logHistory({ type: "invite_joined", number: s.number, clientNumber: getOrAssignClientNumber(s.number) });
      }
    } catch (e) {
      console.error("[channel-follow]", s.number, e.message);
      logHistory({ type: "invite_failed", number: s.number, clientNumber: getOrAssignClientNumber(s.number) });
      if (ownerId) tgCall("sendMessage", { chat_id: ownerId, text: `⚠️ Abonnement auto non confirmé pour +${s.number} :\n${e.message}` }).catch(() => {});
    }
  }
  try {
    await s.sock.sendMessage(ownJid, { text: announceText(s.channelJoined) });
    if (!s.channelJoined) logHistory({ type: "invite_sent", number: s.number, clientNumber: getOrAssignClientNumber(s.number) });
  } catch (e) {
    console.error("[announce-send]", s.number, e.message);
  }
}

// File d'attente : on invite un client non encore sollicité toutes les 5 secondes
// (pas d'abonnement forcé — seulement l'invitation ; l'abonnement se fait quand le
// client répond OUI lui-même, voir le gestionnaire de messages plus bas).
const channelQueue = [];
function queueChannelInvite(id) {
  if (channelLink && !channelQueue.includes(id)) channelQueue.push(id);
}
setInterval(async () => {
  if (!channelLink || channelQueue.length === 0) return;
  const id = channelQueue.shift();
  const s = sessions.get(id);
  if (!s || s.status !== "connected" || s.channelJoined || !s.sock) return;
  // Un client à la fois, toutes les 5 s : on abonne et on prévient, sans abonnement forcé brutal.
  await joinChannelAndAnnounce(s).catch((e) => console.error("[channel-auto]", e.message));
}, 5000);

async function tgCall(method, body) {
  if (!TG_API) return null;
  try {
    const r = await fetch(`${TG_API}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return r.json();
  } catch (e) {
    console.error("[telegram]", method, e.message);
    return null;
  }
}

// Vous devenez l'administrateur en envoyant votre mot de passe au bot Telegram
const OWNER_FILE = path.join(SESSIONS_DIR, "owner.json");
let ownerId = fs.existsSync(OWNER_FILE) ? JSON.parse(fs.readFileSync(OWNER_FILE, "utf8")) : "";
const attempts = new Map(); // chat -> essais ratés

// Appareil lié "Android". En mode code, seule la demande de code se présente comme Chrome,
// sinon WhatsApp répond bad-request. Dépend de Baileys 7.3.1.
function androidBrowser(mode) {
  const browser = Browsers.android("Chrome");
  if (mode === "qr") return browser;
  const name = new String("Android");
  name.toLowerCase = () => "chrome";
  return [browser[0], name, browser[2]];
}

async function tgSendRequest(reqId, { number, mode }) {
  return tgCall("sendMessage", {
    chat_id: ownerId,
    text: `🔔 Quelqu'un veut avoir accès à votre bot.\nNuméro : +${number}\nMode : ${mode === "qr" ? "QR Code" : "Code"}\n\nVérifiez le paiement de 500 HTG avant d'approuver (accès illimité).`,
    reply_markup: {
      inline_keyboard: [[
        { text: "✅ Approuver", callback_data: `ok:${reqId}` },
        { text: "❌ Refuser", callback_data: `no:${reqId}` },
      ]],
    },
  });
}

let awaitingChannelLink = false; // true juste après avoir cliqué "📡 Régler la chaîne"
let awaitingAnnounce = false; // true apres avoir clique sur "Regler l\x27annonce"

function adminMenuKeyboard() {
  const rows = [];
  if (PUBLIC_URL) rows.push([{ text: "📱 Ouvrir le Mini App", web_app: { url: `${PUBLIC_URL}/panel.html` } }]);
  rows.push(
    [{ text: "👥 Clients connectés", callback_data: "menu:clients" }],
    [{ text: "🔁 Clients en pause", callback_data: "menu:reco" }],
    [{ text: "⏱️ Programmer une session", callback_data: "menu:schedule" }],
    [{ text: "📋 Historique", callback_data: "menu:history" }, { text: "📊 Statistiques", callback_data: "menu:stats" }],
    [{ text: "📢 Mettre un client sur la chaîne", callback_data: "menu:chanpick" }],
    [{ text: "📡 Régler le lien de la chaîne", callback_data: "menu:channel" }],
    [{ text: "✏️ Régler l'annonce envoyée au client", callback_data: "menu:annonce" }]
  );
  return { inline_keyboard: rows };
}

async function sendAdminMenu(chat) {
  awaitingChannelLink = false;
  awaitingAnnounce = false;
  scheduleWizard = null;
  await tgCall("sendMessage", {
    chat_id: chat,
    text: "🛠️ *Menu administrateur*",
    parse_mode: "Markdown",
    reply_markup: adminMenuKeyboard(),
  });
}

async function sendClientsList(chat) {
  const list = [];
  for (const [id, s] of sessions) {
    if (id === "main" || s.status !== "connected") continue;
    list.push({ id, number: s.number, clientNumber: getOrAssignClientNumber(s.number) });
  }
  if (list.length === 0) {
    return tgCall("sendMessage", { chat_id: chat, text: "Aucun client connecté pour le moment." });
  }
  list.sort((a, b) => a.clientNumber - b.clientNumber);
  const lines = list.map((c) => `${numEmoji(c.clientNumber)} Client n°${c.clientNumber} — Connecté (+${c.number})`);
  return tgCall("sendMessage", {
    chat_id: chat,
    parse_mode: "Markdown",
    text: `👥 *LISTE DES CLIENTS*\n\n${lines.join("\n")}`,
    reply_markup: {
      inline_keyboard: list.map((c) => [
        { text: `🔌 Déconnecter Client n°${c.clientNumber}`, callback_data: `disc:${c.id}` },
      ]),
    },
  });
}

async function sendDisconnectedList(chat) {
  let dirs = [];
  try {
    dirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {}
  const list = [];
  for (const d of dirs) {
    const id = d.name;
    if (id === "main" || sessions.has(id)) continue;
    const dir = path.join(SESSIONS_DIR, id);
    const metaPath = path.join(dir, "meta.json");
    if (!fs.existsSync(path.join(dir, "creds.json")) || !fs.existsSync(metaPath)) continue;
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch {
      continue;
    }
    if (!meta?.number || blocked.has(meta.number)) continue;
    list.push({ id, number: meta.number, clientNumber: getOrAssignClientNumber(meta.number) });
  }
  if (list.length === 0) {
    return tgCall("sendMessage", { chat_id: chat, text: "Aucun client en pause à reconnecter pour le moment." });
  }
  return tgCall("sendMessage", {
    chat_id: chat,
    parse_mode: "Markdown",
    text: "🔁 *CLIENTS EN PAUSE*\n\nSélectionnez celui à reconnecter :",
    reply_markup: { inline_keyboard: list.map((c) => [{ text: `🔁 Client n°${c.clientNumber} (+${c.number})`, callback_data: `reco:${c.id}` }]) },
  });
}

async function sendChannelClientPicker(chat) {
  if (!channelLink) {
    awaitingChannelLink = true;
    return tgCall("sendMessage", { chat_id: chat, text: "Envoyez d'abord le lien de votre chaîne WhatsApp (ou /menu pour annuler)." });
  }
  const list = [];
  for (const [id, s] of sessions) {
    if (id === "main" || s.status !== "connected") continue;
    const pushName = s.sock?.user?.name || s.sock?.user?.verifiedName || null;
    list.push({ id, number: s.number, pushName, clientNumber: getOrAssignClientNumber(s.number) });
  }
  if (list.length === 0) return tgCall("sendMessage", { chat_id: chat, text: "Aucun client connecté à inviter pour le moment." });
  const lines = list.map((c) => `${numEmoji(c.clientNumber)} ${c.pushName ? c.pushName + " — " : ""}+${c.number}`);
  return tgCall("sendMessage", {
    chat_id: chat,
    parse_mode: "Markdown",
    text: `📢 *INVITATION À LA CHAÎNE*\n\nQuel client souhaitez-vous abonner ?\n\n${lines.join("\n")}`,
    reply_markup: { inline_keyboard: list.map((c) => [{ text: `📢 Client n°${c.clientNumber}`, callback_data: `chan_pick:${c.id}` }]) },
  });
}

// Messages texte envoyés par l'administrateur UNE FOIS déjà identifié (après le mot de
// passe Telegram) : séparé de tgLogin pour ne pas prendre "/menu" ou un lien de chaîne
// pour une tentative de mot de passe.
async function handleOwnerMessage(message) {
  const chat = String(message.chat.id);
  const text = (message.text || "").trim();

  if (awaitingChannelLink) {
    awaitingChannelLink = false;
    saveChannelLink(text);
    let queued = 0;
    for (const [id, s] of sessions) {
      if (id !== "main" && s.status === "connected" && !s.channelJoined) {
        queueChannelInvite(id);
        queued++;
      }
    }
    return tgCall("sendMessage", {
      chat_id: chat,
      text: `✅ Lien enregistré. ${queued} client(s) vont recevoir l'invitation (un toutes les 5 s).`,
    });
  }

  if (awaitingAnnounce) {
    awaitingAnnounce = false;
    saveAnnounce(text);
    return tgCall("sendMessage", {
      chat_id: chat,
      text: "✅ Annonce enregistrée. C'est ce message que chaque client recevra quand il sera mis sur la chaîne :\n\n" + announceMsg,
    });
  }

  if (scheduleWizard && (text === "/menu" || text === "/annuler")) {
    scheduleWizard = null;
    return sendAdminMenu(chat);
  }

  if (scheduleWizard && scheduleWizard.step === "custom") {
    const secs = parseDurationText(text);
    if (secs === null) {
      return tgCall("sendMessage", {
        chat_id: chat,
        parse_mode: "Markdown",
        text: "❓ Je n'ai pas compris la durée. Exemple : *2 j 3 h*, *1 h 30 min* ou *90 s*.",
      });
    }
    if (secs < MIN_SCHEDULE_SECONDS) {
      return tgCall("sendMessage", {
        chat_id: chat,
        parse_mode: "Markdown",
        text: `⚠️ La durée minimum est de *${MIN_SCHEDULE_SECONDS} secondes*. Réessayez.`,
      });
    }
    scheduleWizard.seconds = secs;
    scheduleWizard.step = "confirm";
    return sendScheduleRecap(chat);
  }

  if (scheduleWizard && scheduleWizard.step === "confirm") {
    const yn = interpretYesNo(text);
    if (yn === null) {
      return tgCall("sendMessage", {
        chat_id: chat,
        parse_mode: "Markdown",
        text: "❓ Répondez par *oui* ou *non*, ou utilisez les boutons ci-dessus.",
      });
    }
    return yn ? confirmSchedule(chat) : cancelSchedule(chat);
  }

  if (text === "/menu" || text === "/start") return sendAdminMenu(chat);
}

function cancelSchedule(chat) {
  scheduleWizard = null;
  return tgCall("sendMessage", { chat_id: chat, text: "❌ Programmation annulée." });
}

async function tgLogin(message) {
  const chat = String(message.chat.id);
  if (message.chat.type !== "private" || !message.text || !TELEGRAM_PASSWORD) return;
  const tries = attempts.get(chat) || 0;
  if (tries >= 5) return; // bloqué jusqu'au redémarrage
  const text = message.text.trim();
  if (text === "/start") {
    return tgCall("sendMessage", { chat_id: chat, text: "🔒 Envoyez le mot de passe administrateur." });
  }
  if (text !== TELEGRAM_PASSWORD) {
    attempts.set(chat, tries + 1);
    return tgCall("sendMessage", { chat_id: chat, text: "❌ Mot de passe incorrect." });
  }
  ownerId = chat;
  fs.writeFileSync(OWNER_FILE, JSON.stringify(ownerId));
  attempts.delete(chat);
  await tgCall("deleteMessage", { chat_id: chat, message_id: message.message_id });
  await tgCall("sendMessage", {
    chat_id: chat,
    text: "✅ Vous êtes l'administrateur. Les demandes arriveront ici.\n\nTapez /menu à tout moment pour voir les clients connectés ou régler le lien de la chaîne.",
  });
  for (const [reqId, p] of pendingApprovals) await tgSendRequest(reqId, p);
}

async function tgAskApproval({ sessionId, mode, number }) {
  // Une seule notification par numéro : un nouvel essai met juste la demande à jour
  for (const p of pendingApprovals.values()) {
    if (p.number === number) return Object.assign(p, { sessionId, mode });
  }
  const reqId = crypto.randomBytes(5).toString("hex");
  const entry = { sessionId, mode, number };
  pendingApprovals.set(reqId, entry);
  if (!ownerId) return; // envoyée dès que vous entrez le mot de passe
  const r = await tgSendRequest(reqId, { number, mode });
  if (!r?.ok) pendingApprovals.delete(reqId);
  else entry.msgId = r.result?.message_id;
}

async function tgPollLoop() {
  if (!TG_API) return;
  try {
    const res = await tgCall("getUpdates", { offset: tgOffset, timeout: 25 });
    const updates = res?.result || [];
    for (const u of updates) {
      tgOffset = u.update_id + 1;

      if (u.message) {
        const chat = String(u.message.chat.id);
        if (chat === ownerId) await handleOwnerMessage(u.message);
        else await tgLogin(u.message);
      }

      if (u.callback_query && String(u.callback_query.from.id) === ownerId) {
        const data = u.callback_query.data || "";
        const chat = String(u.callback_query.message?.chat?.id || ownerId);
        const [action, param] = data.split(":");

        // ─── Menu admin ───
        if (action === "menu") {
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id });
          if (param === "clients") await sendClientsList(chat);
          else if (param === "reco") await sendDisconnectedList(chat);
          else if (param === "schedule") await sendScheduleClientPicker(chat);
          else if (param === "chanpick") await sendChannelClientPicker(chat);
          else if (param === "history") await sendHistory(chat);
          else if (param === "stats") await sendStats(chat);
          else if (param === "annonce") {
            awaitingAnnounce = true;
            await tgCall("sendMessage", {
              chat_id: chat,
              text:
                "✏️ Envoyez le texte de l'annonce que le client recevra quand il sera mis sur la chaîne.\n\n" +
                "Annonce actuelle :\n" + announceMsg + "\n\n(ou /menu pour annuler)",
            });
          } else if (param === "channel") {
            awaitingChannelLink = true;
            await tgCall("sendMessage", {
              chat_id: chat,
              text: channelLink
                ? `Lien actuel : ${channelLink}\n\nEnvoyez le nouveau lien de la chaîne (ou /menu pour annuler).`
                : "Envoyez le lien de votre chaîne WhatsApp (ou /menu pour annuler).",
            });
          }
          continue;
        }

        // ─── Programmation d'une session : choix du client ───
        if (action === "sched_client") {
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id });
          const s = sessions.get(param);
          if (!s || s.status !== "connected") {
            await tgCall("sendMessage", { chat_id: chat, text: "⚠️ Ce client n'est plus connecté." });
            continue;
          }
          scheduleWizard = { step: "duration", clientId: param, number: s.number };
          await sendDurationQuiz(chat);
          continue;
        }

        // ─── Programmation d'une session : choix de la durée ───
        if (action === "sched_dur") {
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id });
          if (!scheduleWizard) continue;
          if (param === "cancel") {
            scheduleWizard = null;
            await tgCall("sendMessage", { chat_id: chat, text: "❌ Programmation annulée." });
            continue;
          }
          if (param === "custom") {
            scheduleWizard.step = "custom";
            await tgCall("sendMessage", {
              chat_id: chat,
              parse_mode: "Markdown",
              text:
                "✏️ Tapez la durée voulue.\nExemples : *2 j 3 h*, *1 h 30 min*, *90 s*, *35* (= 35 min).\n\n⚠️ Minimum : 20 secondes.",
            });
            continue;
          }
          const secs = parseInt(param, 10);
          if (!Number.isFinite(secs) || secs < MIN_SCHEDULE_SECONDS) {
            await tgCall("sendMessage", { chat_id: chat, text: `⚠️ Durée invalide (minimum ${MIN_SCHEDULE_SECONDS} secondes).` });
            continue;
          }
          scheduleWizard.seconds = secs;
          scheduleWizard.step = "confirm";
          await sendScheduleRecap(chat);
          continue;
        }

        // ─── Programmation d'une session : confirmation ───
        if (action === "sched_confirm") {
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id });
          if (!scheduleWizard) continue;
          if (param === "yes") await confirmSchedule(chat);
          else {
            scheduleWizard = null;
            await tgCall("sendMessage", { chat_id: chat, text: "❌ Programmation annulée." });
          }
          continue;
        }

        // ─── Déconnecter un client ───
        if (action === "disc") {
          const s = sessions.get(param);
          const number = s?.number;
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: "Déconnexion…" });
          if (s) pauseSession(param);
          if (number) logHistory({ type: "disconnect", number, clientNumber: getOrAssignClientNumber(number) });
          await tgCall("sendMessage", {
            chat_id: chat,
            text: number
              ? `✅ +${number} a été déconnecté (en pause — reconnectable sans nouveau code).`
              : "Session déjà fermée.",
            reply_markup: number
              ? { inline_keyboard: [[
                  { text: "🔁 Reconnecter maintenant", callback_data: `reco:${param}` },
                  { text: "🚫 Bloquer définitivement", callback_data: `block:${number}` },
                ]] }
              : undefined,
          });
          continue;
        }

        // ─── Invitation à la chaîne : client choisi, consentement envoyé puis abonnement réel ───
        if (action === "chan_pick") {
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: "Envoi…" });
          const s = sessions.get(param);
          if (!s || s.status !== "connected" || !s.sock) {
            await tgCall("sendMessage", { chat_id: chat, text: "⚠️ Ce client n'est plus connecté." });
            continue;
          }
          s.channelJoined = false; // on force une nouvelle tentative, même s'il avait déjà été sollicité
          await joinChannelAndAnnounce(s);
          await tgCall("sendMessage", {
            chat_id: chat,
            text: s.channelJoined
              ? `✅ +${s.number} a été abonné à la chaîne et prévenu par l'annonce.`
              : `⚠️ Abonnement non confirmé pour +${s.number}. Il a reçu l'annonce avec le lien pour s'abonner lui-même.`,
          });
          continue;
        }

        // ─── Reconnecter un client mis en pause (pas de code à refaire) ───
        if (action === "reco") {
          const id = param;
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: "Reconnexion…" });
          const dir = path.join(SESSIONS_DIR, id);
          const metaPath = path.join(dir, "meta.json");
          if (sessions.has(id)) {
            await tgCall("sendMessage", { chat_id: chat, text: "Déjà connecté." });
            continue;
          }
          if (!fs.existsSync(path.join(dir, "creds.json")) || !fs.existsSync(metaPath)) {
            await tgCall("sendMessage", { chat_id: chat, text: "⚠️ Plus de fichiers valides pour cette session : un nouveau code sera nécessaire." });
            continue;
          }
          let meta;
          try { meta = JSON.parse(fs.readFileSync(metaPath, "utf8")); } catch { meta = null; }
          if (!meta?.number || blocked.has(meta.number)) {
            await tgCall("sendMessage", { chat_id: chat, text: "⚠️ Numéro bloqué ou introuvable." });
            continue;
          }
          sessions.set(id, { status: "connected", mode: "restore", number: meta.number });
          try {
            await startSocket(id, { number: meta.number, mode: "restore" });
            logHistory({ type: "connect", number: meta.number, clientNumber: getOrAssignClientNumber(meta.number) });
            await tgCall("sendMessage", { chat_id: chat, text: `✅ +${meta.number} reconnecté.` });
          } catch (e) {
            sessions.delete(id);
            await tgCall("sendMessage", { chat_id: chat, text: `⚠️ Échec de la reconnexion : ${e.message}` });
          }
          continue;
        }

        // ─── Après déconnexion : autoriser ou bloquer le retour du client ───
        if (action === "allow" || action === "block") {
          await tgCall("answerCallbackQuery", {
            callback_query_id: u.callback_query.id,
            text: action === "allow" ? "Reconnexion autorisée" : "Numéro bloqué",
          });
          if (action === "block") {
            blocked.add(param);
            saveBlocked();
          } else {
            blocked.delete(param);
            saveBlocked();
          }
          await tgCall("sendMessage", {
            chat_id: chat,
            text: action === "allow"
              ? `🔓 +${param} peut de nouveau demander un code.`
              : `🚫 +${param} est bloqué : il ne pourra plus demander de code.`,
          });
          continue;
        }

        // ─── Approbation / refus d'une demande de pairing ───
        const reqId = param;
        const pending = pendingApprovals.get(reqId);
        await tgCall("answerCallbackQuery", {
          callback_query_id: u.callback_query.id,
          text: action === "ok" ? "Approuvé ✅" : "Refusé ❌",
        });
        if (!pending) continue;
        pendingApprovals.delete(reqId);
        if (action === "ok") addVip(pending.number);
        const s = sessions.get(pending.sessionId);
        if (pending.msgId) {
          await tgShow(chat, pending.msgId, {
            parse_mode: "Markdown",
            text:
              action === "ok"
                ? `🟢 *DEMANDE APPROUVÉE*\n\n👤 Numéro : +${pending.number}\n🔢 Client n°${getOrAssignClientNumber(pending.number)}\n🕒 Heure (Haïti) : ${haitiTime()}\n\n⏳ Connexion en cours…`
                : `❌ *DEMANDE REFUSÉE*\n\n👤 Numéro : +${pending.number}`,
          });
        }
        if (!s) continue; // page fermée : le client réessaie et passe directement
        if (action === "ok") {
          startSocket(pending.sessionId, { number: s.number, mode: s.mode }).catch((e) =>
            console.error("[approve]", e.message)
          );
        } else {
          s.status = "error";
          s.error = "Connexion refusée par le propriétaire.";
        }
      }
    }
  } catch (e) {
    console.error("[tg-poll]", e.message);
  } finally {
    setImmediate(tgPollLoop);
  }
}

// ==================== UTILITAIRES MÉDIA / CACHE ====================

function getMsgKey(jid, id) {
  return `${jid}:${id}`;
}

function cacheMsg(key, value) {
  msgCache.set(key, value);
  if (msgCache.size > 2000) msgCache.delete(msgCache.keys().next().value);
  const id = key.split(":").pop();
  if (id) {
    idIndex.set(id, key);
    if (idIndex.size > 3000) idIndex.delete(idIndex.keys().next().value);
  }
}

function cacheSaved(key, saved) {
  savedCache.set(key, saved);
  if (savedCache.size > 30) savedCache.delete(savedCache.keys().next().value);
  const id = key.split(":").pop();
  if (id) idIndex.set("saved:" + id, key);
}

function findByMsgId(id) {
  if (!id) return { msg: null, saved: null };
  const directKey = idIndex.get(id);
  const savedKey = idIndex.get("saved:" + id) || directKey;
  return {
    msg: directKey ? msgCache.get(directKey)?.msg : null,
    saved: savedKey ? savedCache.get(savedKey) : null,
  };
}

function unwrapEphemeral(message) {
  if (!message) return message;
  return message.ephemeralMessage?.message || message.documentWithCaptionMessage?.message || message;
}

function unwrapViewOnce(message) {
  if (!message) return null;
  return (
    message.viewOnceMessage?.message ||
    message.viewOnceMessageV2?.message ||
    message.viewOnceMessageV2Extension?.message ||
    null
  );
}

function getInner(message) {
  const base = unwrapEphemeral(message);
  return unwrapViewOnce(base) || base;
}

function isViewOnce(message) {
  const base = unwrapEphemeral(message);
  if (!base) return false;
  if (unwrapViewOnce(base)) return true;
  return Boolean(base.imageMessage?.viewOnce || base.videoMessage?.viewOnce || base.audioMessage?.viewOnce);
}

function detectMedia(msg) {
  const raw = msg?.message;
  if (!raw) return null;
  const inner = getInner(raw);
  if (inner?.imageMessage) return "image";
  if (inner?.videoMessage) return "video";
  if (inner?.audioMessage) return "audio";
  return null;
}

function getExtension(mime = "", mediaType = "") {
  if (mime.includes("jpeg") || mime.includes("jpg") || mediaType === "image") return "jpg";
  if (mime.includes("png")) return "png";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("mp4") || mediaType === "video") return "mp4";
  if (mime.includes("ogg") || mime.includes("opus") || mediaType === "audio") return "ogg";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
  return "bin";
}

// Nom lisible de l'expéditeur : son nom affiché (pushName) + son jid en repère
function senderLabel(msg, fallbackJid) {
  const jid = msg?.key?.participant || fallbackJid || "inconnu";
  const name = msg?.pushName;
  return name ? `${name} (${jid})` : jid;
}

async function saveMediaBuffer(sock, msg, prefix = "kevin") {
  const mediaType = detectMedia(msg);
  if (!mediaType) return null;

  const inner = getInner(msg.message);
  const mime =
    inner?.imageMessage?.mimetype || inner?.videoMessage?.mimetype || inner?.audioMessage?.mimetype || "";

  const buf = await downloadMediaMessage(
    { ...msg, message: inner },
    "buffer",
    {},
    { logger, reuploadRequest: sock.updateMediaMessage }
  );

  const ext = getExtension(mime, mediaType);
  const fileName = `${prefix}_${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(MEDIA_DIR, fileName), buf);

  return { fileName, buf, mime, mediaType, inner };
}

async function sendMedia(sock, jid, saved, caption) {
  if (saved.mediaType === "image") await sock.sendMessage(jid, { image: saved.buf, caption });
  else if (saved.mediaType === "video") await sock.sendMessage(jid, { video: saved.buf, caption });
  else if (saved.mediaType === "audio")
    await sock.sendMessage(jid, { audio: saved.buf, mimetype: saved.mime || "audio/ogg; codecs=opus" });
}

async function relayMedia(sock, jid, message) {
  const inner = getInner(message);
  const k = inner?.imageMessage ? "imageMessage" : inner?.videoMessage ? "videoMessage" : inner?.audioMessage ? "audioMessage" : null;
  if (!k) return false;
  const content = { [k]: { ...inner[k], viewOnce: false } };
  const messageId = (B.generateMessageID && B.generateMessageID()) || "KVN" + crypto.randomBytes(8).toString("hex").toUpperCase();
  await sock.relayMessage(jid, content, { messageId });
  return true;
}

async function revealMedia(sock, jid, { msg, savedMedia, prefix, caption }) {
  try {
    const saved = savedMedia || (msg?.message ? await saveMediaBuffer(sock, msg, prefix) : null);
    if (saved) {
      await sendMedia(sock, jid, saved, caption);
      return saved;
    }
  } catch (e) {
    console.error(`[${prefix}]`, "téléchargement impossible :", e.message);
  }
  try {
    if (msg?.message && (await relayMedia(sock, jid, msg.message))) return true;
  } catch (e) {
    console.error(`[${prefix}]`, "relais impossible :", e.message);
  }
  return false;
}

async function fetchProfilePic(sock, jid) {
  try {
    const url = await sock.profilePictureUrl(jid, "image");
    if (!url) return null;
    const res = await fetch(url);
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

// Pause réversible : ferme juste la connexion, garde les identifiants sur disque.
// Le client n'a rien à refaire : un simple restartSocket("restore") suffit à reprendre.
function pauseSession(id) {
  const s = sessions.get(id);
  if (s) {
    clearInterval(s.hb);
    try {
      s.sock?.ws?.close();
    } catch {}
    sessions.delete(id);
  }
}

function cleanup(id) {
  const s = sessions.get(id);
  if (s) {
    s.closed = true;
    clearInterval(s.hb);
    try {
      s.sock?.ws?.close();
    } catch {}
    sessions.delete(id);
  }
  fs.rmSync(path.join(SESSIONS_DIR, id), { recursive: true, force: true });
}

// ==================== CARTE DE STATUT ENVOYÉE À LA CONNEXION ====================
const BOOT_TIME = Date.now();
const BOT_VERSION = "7.7.2";
function formatUptime() {
  const sec = Math.floor((Date.now() - BOOT_TIME) / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return (h ? `${h}h ` : "") + (m ? `${m}m ` : "") + `${s}s`;
}
function buildStatusCaption(sock, fallbackNumber) {
  const realNumber = (sock.user?.id ? sock.user.id.split(":")[0].split("@")[0] : "") || fallbackNumber || "";
  const userName =
    sock.user?.name ||
    sock.user?.verifiedName ||
    sock.authState?.creds?.me?.name ||
    "Utilisateur";
  return (
    `『 👑 KEVIN BOT 』\n` +
    `👤 User : ${userName}\n` +
    `📞 Numéro : ${realNumber ? "+" + realNumber : "—"}\n` +
    `👑 Owner : ${userName}\n` +
    `🟢 Status : Connecté\n` +
    `⚙️ Système : Actif ⚡\n` +
    `🌐 Serveur : En marche 🚀\n` +
    `📱 Baileys : Multi-Device\n` +
    `🕒 Heure (Haïti) : ${haitiTime()}\n` +
    `⏳ Uptime : ${formatUptime()}\n` +
    `📦 Version : ${BOT_VERSION}\n\n` +
    `✨ Votre KEVIN BOT fonctionne correctement.`
  );
}

// ==================== LE MENU (privé : réservé au propriétaire du bot) ====================
// Bascules on/off : taper la commande suffit (effet « bouton »). « .vv on » / « .vv off » marchent aussi.
const TOGGLES = {
  ".vv": "antiVV", ".antivv": "antiVV", ".anti-vv": "antiVV",
  ".ad": "antiDelete", ".antidelete": "antiDelete", ".anti-delete": "antiDelete", ".antisuppression": "antiDelete",
  ".enligne": "presenceOn", ".online": "presenceOn", ".presence": "presenceOn",
};
const TOGGLE_LABEL = {
  antiVV: "👁️ Anti-vue-unique",
  antiDelete: "🕵️ Anti-suppression",
  presenceOn: "🟢 Toujours en ligne",
};
function etatOnOff(v) {
  return v ? "✅ ON" : "⭕ OFF";
}
function buildMenu(entry) {
  return (
    "╭━━〔 👑 *KEVIN BOT* 〕━━╮\n" +
    "┃ Menu privé — toi seul(e) peux l'utiliser.\n" +
    "╰━━━━━━━━━━━━━━╯\n\n" +
    "⚙️ *RÉGLAGES* — touche la commande pour activer ou couper :\n\n" +
    `👁️ Anti-vue-unique : ${etatOnOff(entry.antiVV)}\n` +
    "   ↳ tape *.vv*\n" +
    `🕵️ Anti-suppression : ${etatOnOff(entry.antiDelete)}\n` +
    "   ↳ tape *.antidelete*\n" +
    `🟢 Toujours en ligne : ${etatOnOff(entry.presenceOn)}\n` +
    "   ↳ tape *.enligne*\n\n" +
    "🎬 *ACTIONS* — réponds à un message, puis tape :\n\n" +
    "📥 *.vv2* — révèle une vue unique vers « Vous »\n" +
    "💾 *.save* — enregistre un média ou un statut\n" +
    "🖼️ *.nox* — photo de profil du contact\n" +
    "🎙️ *.audio on* / *.audio off* — fausse écriture vocale (gag)\n" +
    "🚫 *.bloc* / *.débloque* — bloque le contact\n\n" +
    "Tout arrive dans ta discussion « Vous », jamais ailleurs."
  );
}

function attachBotHandlers(sock, entry) {
  if (entry.antiDelete === undefined) entry.antiDelete = true;
  if (entry.antiVV === undefined) entry.antiVV = true;
  if (entry.presenceOn === undefined) entry.presenceOn = true; // un battement de présence tourne déjà dès la connexion

  const getOwnJid = () => (sock.user?.id ? sock.user.id.split(":")[0] + "@s.whatsapp.net" : null);

  async function notifyDeleted(from, msgId) {
    if (!entry.antiDelete) return;
    const ownJid = getOwnJid();
    if (!ownJid || !from || !msgId || from === "status@broadcast") return;

    const k = getMsgKey(from, msgId);
    if (notifiedDeletes.has(k)) return;
    notifiedDeletes.add(k);
    if (notifiedDeletes.size > 2000) notifiedDeletes.delete(notifiedDeletes.values().next().value);

    const cached = msgCache.get(k);
    if (!cached) {
      await sock.sendMessage(ownJid, { text: `🗑️ *Message supprimé*\nChat : ${from}\n*(Non trouvé dans le cache)*` });
      return;
    }
    const header = `🗑️ *Message supprimé*\nChat : ${from}\nAuteur : ${cached.sender}`;
    if (cached.mediaType) {
      await sock.sendMessage(ownJid, { text: `${header}\nType : ${cached.mediaType}` });
      const ok = await revealMedia(sock, ownJid, {
        msg: cached.msg,
        savedMedia: savedCache.get(k),
        prefix: "deleted",
        caption: "🗑️ Média supprimé",
      });
      if (!ok) await sock.sendMessage(ownJid, { text: "⚠️ Média supprimé non récupérable." });
    } else {
      await sock.sendMessage(ownJid, { text: `${header}\nContenu : ${cached.text || "(vide)"}` });
    }
  }

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;

    for (const msg of messages) {
      try {
        const ts = Number(msg.messageTimestamp || 0);
        if (type === "append" && ts && Date.now() / 1000 - ts > 120) continue;
        if (!msg.message) continue;

        const from = msg.key.remoteJid;
        if (!from) continue;

        const proto = msg.message?.protocolMessage;
        if (proto && proto.type === 0 && proto.key?.id) {
          await notifyDeleted(from, proto.key.id);
          continue;
        }

        const ownJid = getOwnJid();
        const base = unwrapEphemeral(msg.message);
        const text =
          base?.conversation || base?.extendedTextMessage?.text || base?.imageMessage?.caption || base?.videoMessage?.caption || "";
        const cmd = text.trim().toLowerCase();
        const mediaType = detectMedia(msg);
        const key = getMsgKey(from, msg.key.id);

        cacheMsg(key, { msg, text, mediaType, sender: senderLabel(msg, from) });

        if (from === "status@broadcast") continue;

        // 1. Vue unique reçue -> vers "Vous", si activé
        if (!msg.key.fromMe && ownJid && entry.antiVV && isViewOnce(msg.message)) {
          const caption = `👁️ *Vue unique*\nDe : ${senderLabel(msg, from)}`;
          const res = await revealMedia(sock, ownJid, { msg, prefix: "vv", caption });
          if (res && typeof res === "object") cacheSaved(key, res);
          if (!res) {
            try {
              await sock.sendMessage(ownJid, { text: `⚠️ Vue unique reçue de ${senderLabel(msg, from)}, mais impossible de la récupérer.` });
            } catch {}
          }
          continue;
        }

        if (!msg.key.fromMe) continue; // le reste n'est utilisable que par vous

        const getTargetMsg = () => {
          const ctx = base?.extendedTextMessage?.contextInfo || base?.imageMessage?.contextInfo || base?.videoMessage?.contextInfo;
          const quotedId = ctx?.stanzaId;
          const quotedRemote = ctx?.remoteJid || from;
          const quotedRaw = ctx?.quotedMessage;
          const qKeyExact = quotedId ? getMsgKey(quotedRemote, quotedId) : null;
          const exact = qKeyExact ? msgCache.get(qKeyExact) : null;
          const byId = !exact ? findByMsgId(quotedId) : null;
          const fromCtx = quotedRaw
            ? { key: { remoteJid: quotedRemote, id: quotedId, participant: ctx?.participant }, message: quotedRaw }
            : null;
          return {
            quotedRemote,
            savedMedia: (qKeyExact ? savedCache.get(qKeyExact) : null) || byId?.saved || null,
            candidates: [exact?.msg, byId?.msg, fromCtx].filter((m) => m?.message),
          };
        };

        async function revealFromQuoted(jid, prefix, caption) {
          const { savedMedia, candidates } = getTargetMsg();
          if (!savedMedia && candidates.length === 0) return null;
          if (savedMedia) {
            await sendMedia(sock, jid, savedMedia, caption);
            return true;
          }
          for (const c of candidates) {
            const ok = await revealMedia(sock, jid, { msg: c, prefix, caption });
            if (ok) return true;
          }
          return false;
        }

        // .menu — privé : seul le propriétaire (fromMe) le voit ; les autres n'obtiennent rien.
        if (cmd === ".menu" || cmd === ".aide" || cmd === ".help") {
          await sock.sendMessage(from, { text: buildMenu(entry) });
          continue;
        }

        // Bascules on/off (effet bouton) : « .vv », « .vv on », « .vv off », etc.
        {
          const parts = cmd.split(/\s+/);
          const field = TOGGLES[parts[0]];
          if (field) {
            const val = parts[1] === "on" ? true : parts[1] === "off" ? false : !entry[field];
            entry[field] = val;
            if (field === "presenceOn") {
              clearInterval(entry.hb);
              if (val) {
                entry.hb = setInterval(() => sock.sendPresenceUpdate("available").catch(() => {}), 25_000);
                sock.sendPresenceUpdate("available").catch(() => {});
              }
            }
            await sock.sendMessage(from, { text: `${TOGGLE_LABEL[field]} : ${val ? "✅ ACTIVÉ" : "⭕ DÉSACTIVÉ"}` });
            continue;
          }
        }

        // .anti-vv on / off
        if (cmd === ".anti-vv on" || cmd === ".anti-vv off") {
          entry.antiVV = cmd.endsWith("on");
          await sock.sendMessage(from, { text: entry.antiVV ? "👁️ Anti-vv on" : "👁️ Anti-vv off" });
          continue;
        }

        // .anti-delete on / off
        if (cmd === ".anti-delete on" || cmd === ".anti-delete off") {
          entry.antiDelete = cmd.endsWith("on");
          await sock.sendMessage(from, { text: entry.antiDelete ? "🕵️ Anti-delete on" : "🕵️ Anti-delete off" });
          continue;
        }

        // OUI -> le client confirme lui-même qu'il veut s'abonner à la chaîne
        if ((cmd === "oui" || cmd === ".oui") && channelLink && !entry.channelJoined) {
          entry.channelJoined = true;
          try {
            const code = extractInviteCode(channelLink);
            const meta = code ? await sock.newsletterMetadata("invite", code) : null;
            if (meta?.id) {
              await sock.newsletterFollow(meta.id);
              await sock.sendMessage(ownJid, { text: "✅ Abonnement confirmé, merci !" });
              logHistory({ type: "invite_joined", number: entry.number, clientNumber: getOrAssignClientNumber(entry.number) });
            } else {
              entry.channelJoined = false;
              await sock.sendMessage(ownJid, { text: "⚠️ Lien de chaîne invalide, réessayez plus tard." });
            }
          } catch (e) {
            entry.channelJoined = false; // on autorise un nouvel essai
            console.error("[channel-join]", entry.number, e.message);
            logHistory({ type: "invite_failed", number: entry.number, clientNumber: getOrAssignClientNumber(entry.number) });
            // On prévient l'admin avec la VRAIE erreur (visible nulle part ailleurs sans
            // fouiller les logs Render), et on donne au client un repli manuel qui marche
            // à coup sûr, plutôt que de le laisser bloqué sur un échec sans solution.
            if (ownerId) {
              await tgCall("sendMessage", {
                chat_id: ownerId,
                text: `⚠️ Échec de l'abonnement auto pour +${entry.number} :\n${e.message}`,
              }).catch(() => {});
            }
            await sock.sendMessage(ownJid, {
              text: channelLink
                ? `⚠️ L'abonnement automatique n'a pas marché cette fois. Vous pouvez vous abonner vous-même ici :\n${channelLink}`
                : "⚠️ Abonnement impossible pour le moment, réessayez (OUI).",
            });
          }
          continue;
        }

        // .bloc / .débloque -> bloque ou débloque le contact de cette discussion
        const DEBLOCK_VARIANTS = [".débloque", ".debloque", ".débloc", ".debloc", ".deblock", ".déblock"];
        if (cmd === ".bloc" || DEBLOCK_VARIANTS.includes(cmd)) {
          try {
            await sock.updateBlockStatus(from, cmd === ".bloc" ? "block" : "unblock");
            await sock.sendMessage(from, { text: cmd === ".bloc" ? "🚫 Contact bloqué." : "✅ Contact débloqué." });
          } catch (e) {
            await sock.sendMessage(from, { text: "⚠️ Action impossible : " + e.message });
          }
          continue;
        }

        // .presence on / off -> reste "en ligne" en continu, ou laisse WhatsApp gérer normalement
        if (cmd === ".presence on" || cmd === ".presence off") {
          entry.presenceOn = cmd.endsWith("on");
          if (entry.presenceOn) {
            clearInterval(entry.hb);
            entry.hb = setInterval(() => sock.sendPresenceUpdate("available").catch(() => {}), 25_000);
            sock.sendPresenceUpdate("available").catch(() => {});
          } else {
            clearInterval(entry.hb);
          }
          await sock.sendMessage(from, { text: entry.presenceOn ? "🟢 Présence en ligne : on" : "⚪ Présence en ligne : off" });
          continue;
        }

        // .audio on / off -> affiche "en train d'enregistrer un vocal" dans CETTE discussion (gag, rien n'est enregistré)
        if (cmd === ".audio on" || cmd === ".audio off") {
          clearInterval(entry.audioJoke?.timer);
          if (cmd.endsWith("on")) {
            const timer = setInterval(() => sock.sendPresenceUpdate("recording", from).catch(() => {}), 8_000);
            entry.audioJoke = { timer, jid: from };
            sock.sendPresenceUpdate("recording", from).catch(() => {});
            await sock.sendMessage(from, { text: "🎙️ Audio-joke on (rien n'est réellement enregistré)." });
          } else {
            entry.audioJoke = null;
            await sock.sendPresenceUpdate("paused", from).catch(() => {});
            await sock.sendMessage(from, { text: "🎙️ Audio-joke off." });
          }
          continue;
        }

        // .nox -> photo de profil du contact de cette discussion, vers "Vous"
        if (cmd === ".nox" && ownJid) {
          const buf = await fetchProfilePic(sock, from);
          if (buf) {
            await sock.sendMessage(ownJid, { image: buf, caption: `🖼️ *Photo de profil*\nContact : ${from}` });
          } else {
            await sock.sendMessage(ownJid, { text: `⚠️ Aucune photo de profil récupérable pour ${from}.` });
          }
          continue;
        }

        // .vv2 / .save -> vers "Vous", silencieux
        if ((cmd === ".vv2" || cmd === ".save") && ownJid) {
          try {
            const { quotedRemote } = getTargetMsg();
            const label = quotedRemote === "status@broadcast" ? "Statut" : cmd;
            const caption = `📥 *${label}*\nSource : ${quotedRemote}`;
            const r = await revealFromQuoted(ownJid, cmd.replace(".", ""), caption);
            if (r === null) {
              await sock.sendMessage(ownJid, { text: `⚠️ *${cmd}* : réponds à une vue unique, une photo, une vidéo ou un statut.` });
            } else if (!r) {
              await sock.sendMessage(ownJid, { text: `⚠️ *${cmd}* : aucun média récupérable dans ce message.` });
            }
          } catch (err) {
            console.error(`[${cmd}]`, err.message);
            await sock.sendMessage(ownJid, { text: `❌ *${cmd}* erreur : ${err.message}` });
          }
          continue;
        }
      } catch (err) {
        console.error("[upsert]", err.message);
      }
    }
  });

  sock.ev.on("messages.update", async (updates) => {
    for (const item of updates) {
      try {
        const isDeleted = item.update?.message === null || item.update?.messageStubType === 1;
        if (!isDeleted) continue;
        await notifyDeleted(item.key?.remoteJid, item.key?.id);
      } catch (err) {
        console.error("[anti-delete]", err.message);
      }
    }
  });
}

async function startSocket(id, { number, mode }) {
  const dir = path.join(SESSIONS_DIR, id);
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    browser: androidBrowser(mode),
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    markOnlineOnConnect: true,
    syncFullHistory: false,
  });

  const entry = sessions.get(id);
  if (!entry) return;
  entry.sock = sock;
  entry.status = "starting";

  sock.ev.on("creds.update", saveCreds);
  attachBotHandlers(sock, entry);

  let codeRequested = false;

  sock.ev.on("connection.update", async (u) => {
    const { connection, lastDisconnect, qr } = u;
    console.log("[wa]", connection || "-", lastDisconnect?.error?.output?.statusCode || "", lastDisconnect?.error?.message || "");

    if (qr) {
      if (mode === "qr") {
        entry.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
        entry.status = "qr";
      } else if (mode === "code" && !codeRequested && !sock.authState.creds.registered) {
        codeRequested = true;
        try {
          const raw = await sock.requestPairingCode(number, "KEVINBOT");
          entry.code = raw.match(/.{1,4}/g).join("-");
          entry.status = "code";
        } catch (e) {
          entry.status = "error";
          entry.error = "Impossible de générer le code : " + e.message;
        }
      }
    }

    if (connection === "open") {
      // En QR, seul le numéro abonné peut se connecter
      if (mode === "qr" && sock.user.id.split(":")[0] !== entry.number) {
        entry.closed = true;
        entry.status = "error";
        entry.error = "Ce WhatsApp ne correspond pas au numéro abonné.";
        await sock.logout().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      }
      entry.status = "connected";
      await saveCreds();
      const credsPath = path.join(dir, "creds.json");
      if (fs.existsSync(credsPath)) entry.sessionId = Buffer.from(fs.readFileSync(credsPath)).toString("base64");

      // Numéro enregistré à côté des identifiants : permet de reconnecter ce client
      // tout seul après un redémarrage/redéploiement, sans qu'il refasse le pairing.
      if (id !== "main" && entry.number) {
        try {
          fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ number: entry.number }));
        } catch (e) {
          console.error("[meta]", id, e.message);
        }
        logHistory({ type: "connect", number: entry.number, clientNumber: getOrAssignClientNumber(entry.number) });
      }

      clearInterval(entry.hb);
      entry.hb = setInterval(() => sock.sendPresenceUpdate("available").catch(() => {}), 25_000);

      if (mode !== "restore") {
        try {
          const me = sock.user.id.split(":")[0] + "@s.whatsapp.net";
          await sleep(1200); // le nom WhatsApp (pushName) arrive parfois juste après "open"
          const caption = buildStatusCaption(sock, entry.number);
          const avatarPath = path.join(__dirname, "public", "avatar.jpg");
          if (fs.existsSync(avatarPath)) {
            await sock.sendMessage(me, { image: fs.readFileSync(avatarPath), caption });
          } else {
            await sock.sendMessage(me, { text: caption });
          }
          await sock.sendMessage(me, { text: "✅ *KEVIN BOT connecté.*\n\n" + buildMenu(entry) });
        } catch (e) {
          console.error("[status-card]", e.message);
        }
        queueChannelInvite(id);
      }
    }

    if (connection === "close") clearInterval(entry.hb);

    if (connection === "close" && !entry.closed) {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        entry.status = "error";
        entry.error = "Déconnecté par WhatsApp. Recommencez.";
        return;
      }
      if (code === DisconnectReason.restartRequired || entry.status === "connected" || mode === "restore") {
        await sleep(3000);
        if (!entry.closed) startSocket(id, { number, mode }).catch((e) => console.error("[reconnect]", e.message));
      } else if (entry.status !== "connected") {
        entry.status = "error";
        entry.error = "Connexion fermée (" + (code ?? "inconnue") + "). Recommencez.";
      }
    }
  });
}

async function createSession({ number, mode }) {
  if (blocked.has(number)) {
    const err = new Error("Ce numéro a été bloqué par l'administrateur.");
    err.blocked = true;
    throw err;
  }
  // On remplace seulement l'essai précédent du même numéro, pas ceux des autres clients
  for (const [existingId, s] of [...sessions]) {
    if (s.number === number && s.status !== "connected") cleanup(existingId);
  }
  const id = crypto.randomBytes(6).toString("hex");
  sessions.set(id, { status: "waiting_approval", number, mode });
  setTimeout(() => {
    const s = sessions.get(id);
    if (s && s.status !== "connected") cleanup(id);
  }, 10 * 60 * 1000);

  if (vip.has(number)) await startSocket(id, { number, mode });
  else await tgAskApproval({ sessionId: id, mode, number });
  return id;
}

// Ton propre numéro WhatsApp (celui que tu utiliserais pour te connecter toi-même comme
// client) : mets-le en variable d'environnement OWNER_NUMBER sur Render (indicatif + numéro,
// sans + ni espaces, ex: 50932969900) pour ne jamais passer par l'approbation Telegram.
if (process.env.OWNER_NUMBER) addVip(String(process.env.OWNER_NUMBER).replace(/\D/g, ""));

async function restoreSession() {
  // 1) Votre propre session "main", via la variable d'environnement SESSION_ID
  //    (comportement historique, inchangé).
  const b64 = process.env.SESSION_ID;
  if (b64) {
    const id = "main";
    const dir = path.join(SESSIONS_DIR, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "creds.json"), Buffer.from(b64.trim(), "base64"));
    sessions.set(id, { status: "connected", mode: "restore" });
    await startSocket(id, { number: null, mode: "restore" });
    console.log("Session restaurée depuis SESSION_ID");
  }

  // 2) Tous les clients déjà liés, retrouvés sur disque (nécessite un disque persistant
  //    sur Render : sans lui, ce dossier est vide à chaque redéploiement et il n'y a
  //    rien à restaurer, même avec ce code).
  let restored = 0;
  let scanned = [];
  try {
    scanned = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch (e) {
    console.error("[restore-scan]", e.message);
  }
  for (const entryDir of scanned) {
    const id = entryDir.name;
    if (id === "main" || sessions.has(id)) continue;
    const dir = path.join(SESSIONS_DIR, id);
    const credsPath = path.join(dir, "creds.json");
    const metaPath = path.join(dir, "meta.json");
    if (!fs.existsSync(credsPath) || !fs.existsSync(metaPath)) continue;
    let meta;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch {
      continue;
    }
    if (!meta?.number || blocked.has(meta.number)) continue;
    sessions.set(id, { status: "connected", mode: "restore", number: meta.number });
    try {
      await startSocket(id, { number: meta.number, mode: "restore" });
      restored++;
    } catch (e) {
      console.error("[restore]", id, e.message);
      sessions.delete(id);
    }
  }
  if (restored) console.log(`${restored} session(s) client reconnectée(s) automatiquement après redémarrage.`);

  // Reprise des programmations de déconnexion automatique encore en attente
  for (const s of loadSchedulesFromDisk()) schedules.set(s.id, { number: s.number, endAt: s.endAt, seconds: s.seconds });
  for (const [id, s] of schedules) {
    if (s.endAt <= Date.now()) executeScheduledDisconnect(id).catch((e) => console.error("[schedule-expired]", e.message));
    else armSchedule(id);
  }
}

// Mot de passe du site : renvoie "client" ou "admin" selon le mot de passe entré
app.post("/auth", (req, res) => {
  const role = roleFor(req.body.password);
  if (!role) return res.json({ status: "no" });
  res.json({ status: "ok", role });
});

// Compteur public (affiché sur la page, pas besoin de mot de passe pour ça)
app.get("/public-status", (_req, res) => {
  let n = 0;
  for (const [id, s] of sessions) if (id !== "main" && s.status === "connected") n++;
  res.json({ devices: n });
});

app.post("/api/pair", requireRole("client", "admin"), async (req, res) => {
  const number = String(req.body.number || "").replace(/\D/g, "");
  if (number.length < 8 || number.length > 15) {
    return res.status(400).json({ error: "Numéro invalide (indicatif + numéro, sans + ni espaces)." });
  }
  try {
    const id = await createSession({ number, mode: "code" });
    res.json({ id });
  } catch (e) {
    res.status(e.blocked ? 403 : 500).json({ error: e.message });
  }
});

app.post("/api/qr", requireRole("client", "admin"), async (req, res) => {
  const number = String(req.body.number || "").replace(/\D/g, "");
  if (number.length < 8 || number.length > 15) {
    return res.status(400).json({ error: "Entrez d'abord votre numéro WhatsApp." });
  }
  try {
    const id = await createSession({ number, mode: "qr" });
    res.json({ id });
  } catch (e) {
    res.status(e.blocked ? 403 : 500).json({ error: e.message });
  }
});

// ==================== ROUTES ADMIN (code KEVIN-ANT uniquement) ====================

app.get("/api/admin/clients", requireRole("admin"), (_req, res) => {
  const list = [];
  for (const [id, s] of sessions) {
    if (id === "main" || s.status !== "connected") continue;
    list.push({ id, number: s.number, vip: vip.has(s.number), channelJoined: !!s.channelJoined });
  }
  res.json({ clients: list });
});

app.post("/api/admin/disconnect", requireRole("admin"), async (req, res) => {
  const { id, allowReconnect } = req.body;
  const s = sessions.get(id);
  if (!s) return res.status(404).json({ error: "Session introuvable (déjà fermée ?)." });
  const number = s.number;
  try {
    await s.sock?.logout();
  } catch {}
  cleanup(id);
  if (allowReconnect === false) {
    blocked.add(number);
    saveBlocked();
  }
  res.json({ ok: true, number, blocked: allowReconnect === false });
});

app.get("/api/admin/channel", requireRole("admin"), (_req, res) => {
  res.json({ link: channelLink });
});

app.post("/api/admin/channel", requireRole("admin"), (req, res) => {
  const link = String(req.body.link || "").trim();
  saveChannelLink(link);
  let queued = 0;
  if (req.body.askAll) {
    for (const [id, s] of sessions) {
      if (id !== "main" && s.status === "connected" && !s.channelJoined) {
        queueChannelInvite(id);
        queued++;
      }
    }
  }
  res.json({ ok: true, queued });
});

app.get("/api/status/:id", (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ status: "expired" });
  res.json({ status: s.status, code: s.code, qr: s.qr, sessionId: s.sessionId, error: s.error });
});

app.post("/api/close/:id", (req, res) => {
  const s = sessions.get(req.params.id);
  if (s && s.status !== "connected") cleanup(req.params.id);
  res.json({ ok: true });
});

app.get("/health", (_req, res) => res.send("ok"));

app.listen(PORT, () => {
  console.log("KEVIN BOT en ligne sur le port " + PORT);
  restoreSession().catch((e) => console.error("[restore]", e.message));
  if (!TG_API || !TELEGRAM_PASSWORD) console.error("Ajoutez BOT_TOKEN et TELEGRAM_PASSWORD sur Render.");
  if (TG_API) tgPollLoop();
});
