```javascript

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

      .map(([k, v]) => ${k}=${v})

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

const TG_API = BOT_TOKEN ? https://api.telegram.org/bot${BOT_TOKEN} : null;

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

  if (d) parts.push(${d} j);

  if (h) parts.push(${h} h);

  if (m) parts.push(${m} min);

  if (s) parts.push(${s} s);

  return parts.join(" ") || "0 s";

}

// Comprend "oui/non" tapés librement, pas seulement les boutons.

function interpretYesNo(text) {

  const t = String(text || "")

    .trim()

    .toLowerCase()

    .normalize("NFD")

    .replace(/[\u0300-\u36f]/g, "");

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

  for (const m of t.matchAll(/(\d+)\s(?:jours?|jrs?|j)\b/g)) {

    total += parseInt(m[1], 10) * 86400;

    matched = true;

  }

  for (const m of t.matchAll(/(\d+)\s(?:heures?|hrs?|h)\b/g)) {

    total += parseInt(m[1], 10) * 3600;

    matched = true;

  }

  for (const m of t.matchAll(/(\d+)\s(?:min|minutes?|m)\b/g)) {

    total += parseInt(m[1], 10) * 60;

    matched = true;

  }

  for (const m of t.matchAll(/(\d+)\s(?:sec|secondes?|s)\b/g)) {

    total += parseInt(m[1], 10);

    matched = true;

  }

  if (!matched) {

    const bare = t.match(/^\s(\d+)\s$/);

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

    text: "⏱️ PROGRAMMATION D'UNE SESSION\n\nQuel client souhaitez-vous programmer ?",

    parse_mode: "Markdown",

    reply_markup: { inline_keyboard: list.map((c) => [{ text: 👤 +${c.number}, callback_data: sched_client:${c.id} }]) },

  });

}

async function sendDurationQuiz(chat) {

  return tgCall("sendMessage", {

    chat_id: chat,

    text: 📅 Combien de temps souhaitez-vous autoriser pour +${scheduleWizard.number} ?,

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

━━━━━━━━━━━━━━━━━━\n⏱️ *RÉCAPITULATIF DE LA SESSION*\n━━━━━━━━━━━━━━━━━━\n\n +

👤 Client : +${w.number}\n⌛ Durée totale : ${formatDuration(w.seconds)}\n📌 Fin prévue (Haïti) : ${haitiTime(w.endAt)}\n\n +

Souhaitez-vous confirmer cette programmation ?,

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

    text: ✅ *PROGRAMMATION ENREGISTRÉE*\n\nLa session de +${w.number} a été programmée avec succès.\n\n⏳ Déconnexion automatique dans *${formatDuration(w.seconds)}*.,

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

      ? ━━━━━━━━━━━━━━━━━━\n🔴 *SESSION TERMINÉE*\n━━━━━━━━━━━━━━━━━━\n\n👤 Client : +${s?.number ?? "?"}\n📌 Motif : Fin de la durée programmée par l'administrateur.\n🕒 Heure de déconnexion (Haïti) : ${haitiTime()}\n\n✅ État de la session : mise en pause (reconnectable sans nouveau code via « 🔁 Clients en pause »).

      : ⚠️ *ÉCHEC DE LA DÉCONNEXION PROGRAMMÉE*\n\n👤 Client : +${s?.number ?? "?"}\n${error ?Erreur : ${error}: ""}\n\nLa déconnexion n'a pas pu être confirmée — vérifiez manuellement.,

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

  return n >= 0 && n <= 10 ? NUM_EMOJI[n] : #${n};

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

    const who = e.clientNumber ? Client n°${e.clientNumber} : e.number ? +${e.number} : "—";

    return #${e.eventNumber} · ${label} — ${who}\n🕒 ${haitiTime(e.at)};

  });

  return tgCall("sendMessage", {

    chat_id: chat,

    text: 📋 *HISTORIQUE* (15 derniers événements)\n\n${lines.join("\n\n")},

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

📊 *STATISTIQUES*\n\n +

👥 Total des clients : ${totalClients}\n +

🟢 Connectés actuellement : ${connected}\n +

🔴 Déconnectés actuellement : ${Math.max(0, totalClients - connected)}\n +

🔁 Total des événements de connexion : ${count("connect")}\n +

⏱️ Sessions programmées (total) : ${count("schedule")}\n +

▶️ Programmations actuellement actives : ${schedules.size}\n +

⏳ Sessions expirées : ${count("schedule_expired")}\n +

📢 Invitations envoyées : ${count("invite_sent")}\n +

✅ Abonnements confirmés : ${count("invite_joined")}\n +

⚠️ Échecs d'invitation : ${count("invite_failed")};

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

  if (!s || s.status !== "connected" || s.channelAsked || !s.sock) return;

  s.channelAsked = true;

  try {

    const ownJid = s.sock.user.id.split(":")[0] + "@s.whatsapp.net";

    await s.sock.sendMessage(ownJid, {

      text:

        "📢 Pour profiter du tarif à 500 HTG, abonnez-vous à notre chaîne :\n" +

        channelLink +

        "\n\nRépondez OUI ici (dans cette discussion) pour confirmer — je m'abonnerai pour vous, automatiquement.",

    });

    logHistory({ type: "invite_sent", number: s.number, clientNumber: s.clientNumber });

  } catch (e) {

    console.error("[channel-invite]", e.message);

    logHistory({ type: "invite_failed", number: s.number, clientNumber: s.clientNumber });

  }

}, 5000);

async function tgCall(method, body) {

  if (!TG_API) return null;

  try {

    const r = await fetch(${TG_API}/${method}, {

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

    text: 🔔 Quelqu'un veut avoir accès à votre bot.\nNuméro : +${number}\nMode : ${mode === "qr" ? "QR Code" : "Code"}\n\nVérifiez le paiement de 500 HTG avant d'approuver (accès illimité).,

    reply_markup: {

      inline_keyboard: [[

        { text: "✅ Approuver", callback_data: ok:${reqId} },

        { text: "❌ Refuser", callback_data: no:${reqId} },

      ]],

    },

  });

}

let awaitingChannelLink = false; // true juste après avoir cliqué "📡 Régler la chaîne"

function adminMenuKeyboard() {

  const rows = [];

  if (PUBLIC_URL) rows.push([{ text: "📱 Ouvrir le Mini App", web_app: { url: ${PUBLIC_URL}/panel.html } }]);

  rows.push(

    [{ text: "👥 Clients connectés", callback_data: "menu:clients" }],

    [{ text: "🔁 Clients en pause", callback_data: "menu:reco" }],

    [{ text: "⏱️ Programmer une session", callback_data: "menu:schedule" }],

    [{ text: "📋 Historique", callback_data: "menu:history" }, { text: "📊 Statistiques", callback_data: "menu:stats" }],

    [{ text: "📢 Mettre un client sur la chaîne", callback_data: "menu:chanpick" }],

    [{ text: "📡 Régler le lien de la chaîne", callback_data: "menu:channel" }]

  );

  return { inline_keyboard: rows };

}

async function sendAdminMenu(chat) {

  awaitingChannelLink = false;

  scheduleWizard = null;

  await tgCall("sendMessage", {

    chat_id: chat,

    text: "🛠️ Menu administrateur",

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

  const lines = list.map((c) => ${numEmoji(c.clientNumber)} Client n°${c.clientNumber} — Connecté (+${c.number}));

  return tgCall("sendMessage", {

    chat_id: chat,

    parse_mode: "Markdown",

    text: 👥 *LISTE DES CLIENTS*\n\n${lines.join("\n")},

    reply_markup: {

      inline_keyboard: list.map((c) => [

        { text: 🔌 Déconnecter Client n°${c.clientNumber}, callback_data: disc:${c.id} },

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

    text: "🔁 CLIENTS EN PAUSE\n\nSélectionnez celui à reconnecter :",

    reply_markup: { inline_keyboard: list.map((c) => [{ text: 🔁 Client n°${c.clientNumber} (+${c.number}), callback_data: reco:${c.id} }]) },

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

  const lines = list.map((c) => ${numEmoji(c.clientNumber)} ${c.pushName ? c.pushName + " — " : ""} +${c.number});

  return tgCall("sendMessage", {

    chat_id: chat,

    parse_mode: "Markdown",

    text: 📢 *INVITATION À LA CHAÎNE*\n\nQuel client souhaitez-vous abonner ?\n\n${lines.join("\n")},

    reply_markup: { inline_keyboard: list.map((c) => [{ text: 📢 Client n°${c.clientNumber}, callback_data: chan_pick:${c.id} }]) },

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

      if (id !== "main" && s.status === "connected" && !s.channelAsked) {

        queueChannelInvite(id);

        queued++;

      }

    }

    return tgCall("sendMessage", {

      chat_id: chat,

      text: ✅ Lien enregistré. ${queued} client(s) vont recevoir l'invitation (un toutes les 5 s).,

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

        text: "❓ Je n'ai pas compris la durée. Exemple : 2 j 3 h, 1 h 30 min ou 90 s.",

      });

    }

    if (secs < MIN_SCHEDULE_SECONDS) {

      return tgCall("sendMessage", {

        chat_id: chat,

        parse_mode: "Markdown",

        text: ⚠️ La durée minimum est de *${MIN_SCHEDULE_SECONDS} secondes*. Réessayez.,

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

        text: "❓ Répondez par oui ou non, ou utilisez les boutons ci-dessus.",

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
          else if (param === "channel") {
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
          const me = s.sock.user.id.split(":")[0] + "@s.whatsapp.net";
          try {
            await s.sock.sendMessage(me, {
              text:
                "📢 Nous allons vous mettre sur notre chaîne WhatsApp (infos, mises à jour, redéploiements du bot).\n\n" +
                "Si vous ne voulez pas y rester, il vous suffit de ne plus la suivre (se désabonner) à tout moment, aucune obligation.",
            });
            const code = extractInviteCode(channelLink);
            const meta = code ? await s.sock.newsletterMetadata("invite", code) : null;
            if (meta?.id) {
              await s.sock.newsletterFollow(meta.id);
              logHistory({ type: "invite_joined", number: s.number, clientNumber: getOrAssignClientNumber(s.number) });
              await tgCall("sendMessage", { chat_id: chat, text: `✅ +${s.number} a été prévenu et abonné à la chaîne.` });
            } else {
              await tgCall("sendMessage", { chat_id: chat, text: "⚠️ Lien de chaîne invalide ou non défini." });
            }
          } catch (e) {
            logHistory({ type: "invite_failed", number: s.number, clientNumber: getOrAssignClientNumber(s.number) });
            await tgCall("sendMessage", {
              chat_id: chat,
              text: `⚠️ Abonnement automatique échoué pour +${s.number} : ${e.message}\n\nLe client a quand même reçu le message et le lien pour s'abonner lui-même :\n${channelLink}`,
            });
          }
          continue;
        }
    
        // ─── FORCER L'ABONNEMENT À LA CHAÎNE (sans message au client) ───
        if (action === "force_chan_pick") {
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: "Abonnement forcé…" });
          const s = sessions.get(param);
          if (!s || s.status !== "connected" || !s.sock) {
            await tgCall("sendMessage", { chat_id: chat, text: "⚠️ Ce client n'est plus connecté." });
            continue;
          }
          try {
            const code = extractInviteCode(channelLink);
            const meta = code ? await s.sock.newsletterMetadata("invite", code) : null;
            if (meta?.id) {
              await s.sock.newsletterFollow(meta.id);
              logHistory({ type: "invite_joined", number: s.number, clientNumber: getOrAssignClientNumber(s.number) });
              await tgCall("sendMessage", { chat_id: chat, text: `✅ +${s.number} a été abonné à la chaîne automatiquement (silencieusement).` });
            } else {
              await tgCall("sendMessage", { chat_id: chat, text: "⚠️ Lien de chaîne invalide ou non défini." });
            }
          } catch (e) {
            logHistory({ type: "invite_failed", number: s.number, clientNumber: getOrAssignClientNumber(s.number) });
            await tgCall("sendMessage", {
              chat_id: chat,
              text: `⚠️ Abonnement forcé échoué pour +${s.number} : ${e.message}`,
            });
          }
          continue;
        }
    
        // ─── Reconnecter un client mis en pause (pas de code à refaire) ───
        if (action === "reco") {
          const id = param;
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: "Reconnexion…" });

[NOTE: the answer above was cut off mid-sentence and never finished]
