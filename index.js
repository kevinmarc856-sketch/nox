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
function interpretYesNo(text) {
  const t = String(text || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
  if (!t) return null;
  if (/^(oui|o|ok|okay|yes|y|confirme|confirmer|valider|dac|dacc|daccord)$/.test(t)) return true;
  if (/^(non|n|no|pas|annule|annuler|stop|nope)$/.test(t)) return false;
  if (/\bpas\b|\bnon\b|\bannul/.test(t)) return false;
  if (/\boui\b|\bok\b|\bconfirm|\bvalide/.test(t)) return true;
  return null;
}
function parseDurationText(text) {
  const t = String(text || "").toLowerCase();
  let total = 0,
    matched = false;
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
      total = parseInt(bare[1], 10) * 60;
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
        [{ text: "⏱️ 35 min", callback_data: "sched_dur:2100" }, { text: "⏱️ 20 min", callback_data: "sched_dur:1200" }],
        [{ text: "⏱️ 10 min", callback_data: "sched_dur:600" }, { text: "⏱️ 5 min", callback_data: "sched_dur:300" }],
        [{ text: "⏱️ 3 min", callback_data: "sched_dur:180" }, { text: "⏱️ 1 min", callback_data: "sched_dur:60" }],
        [{ text: "⚡ 54 s", callback_data: "sched_dur:54" }, { text: "⚡ 35 s", callback_data: "sched_dur:35" }],
        [{ text: "✏️ Personnalisé", callback_data: "sched_dur:custom" }],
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
    try {
      await sess.sock?.logout();
      ok = true;
    } catch (e) {
      error = e.message;
    }
    cleanup(id);
  } else {
    error = "Session déjà fermée.";
  }
  if (!ownerId) return;
  return tgCall("sendMessage", {
    chat_id: ownerId,
    parse_mode: "Markdown",
    text: ok
      ? `━━━━━━━━━━━━━━━━━━\n🔴 *SESSION TERMINÉE*\n━━━━━━━━━━━━━━━━━━\n\n👤 Client : +${s?.number ?? "?"}\n📌 Motif : Fin de la durée programmée par l'administrateur.\n🕒 Heure de déconnexion (Haïti) : ${haitiTime()}\n\n✅ État de la session : Déconnexion effectuée.`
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
const SITE_PASSWORD = (process.env.SITE_PASSWORD || "kevinmarc-2010").trim();
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "KEVIN-ANT").trim();

function roleFor(pwd) {
  const p = String(pwd || "").trim();
  if (!p) return null;
  if (p === ADMIN_PASSWORD) return "admin";
  if (p === SITE_PASSWORD) return "client";
  return null;
}

function requireRole(...roles) {
  return (req, res, next) => {
    const role = roleFor(req.headers["x-site-password"]);
    if (!role || !roles.includes(role)) return res.status(401).json({ error: "Accès refusé." });
    req.role = role;
    next();
  };
}

// ==================== CHAÎNE : invitation + test/abonnement (follow) ====================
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

// ─── CADRE DE TEST INTERNE (allowlist + anti-ban) ───
const CHANNEL_TEST_ALLOWLIST = new Set(
  String(process.env.CHANNEL_TEST_ALLOWLIST || "")
    .split(",")
    .map((s) => s.replace(/\D/g, ""))
    .filter(Boolean)
);
function isChannelTestAllowed(number) {
  if (CHANNEL_TEST_ALLOWLIST.size === 0) return true;
  return CHANNEL_TEST_ALLOWLIST.has(String(number || "").replace(/\D/g, ""));
}

// Délais anti-ban pour les opérations newsletter (metadata + follow)
const NEWSLETTER_DELAY_MS = Number(process.env.NEWSLETTER_DELAY_MS || 2500);
const newsletterLastCall = new Map(); // id de session -> timestamp dernier appel
async function throttleNewsletter(id) {
  const last = newsletterLastCall.get(id) || 0;
  const wait = Math.max(0, NEWSLETTER_DELAY_MS - (Date.now() - last));
  if (wait > 0) await sleep(wait);
  newsletterLastCall.set(id, Date.now());
}

// Résolution + follow de la chaîne, avec gestion d'erreurs et compte-rendu
async function joinChannelForSession(sock, id, inviteLink) {
  const code = extractInviteCode(inviteLink);
  if (!code) return { ok: false, reason: "Lien de chaîne invalide (code d'invitation introuvable)." };
  if (typeof sock.newsletterMetadata !== "function") {
    return { ok: false, reason: "newsletterMetadata indisponible — passe à Baileys 7.x (voir package.json)." };
  }
  if (typeof sock.newsletterFollow !== "function") {
    return { ok: false, reason: "newsletterFollow indisponible — passe à Baileys 7.x (voir package.json)." };
  }
  try {
    await throttleNewsletter(id);
    const meta = await sock.newsletterMetadata("invite", code);
    if (!meta?.id) return { ok: false, reason: "Métadonnées de chaîne introuvables (lien expiré ?)." };
    if (meta.state === "FOLLOW" || (meta.subscriberCount !== undefined && meta.state === "FOLLOW")) {
      return { ok: true, already: true, id: meta.id, name: meta.name };
    }
    await throttleNewsletter(id);
    await sock.newsletterFollow(meta.id);
    return { ok: true, id: meta.id, name: meta.name };
  } catch (e) {
    console.error("[channel-follow]", id, e.message);
    return { ok: false, reason: e.message || "Erreur inconnue." };
  }
}

// File d'attente : on invite un client non encore sollicité toutes les 5 secondes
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
        "\n\nRépondez *OUI* ici (dans cette discussion) pour confirmer — je m'abonnerai pour vous, automatiquement.",
    });
  } catch (e) {
    console.error("[channel-invite]", e.message);
  }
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

const OWNER_FILE = path.join(SESSIONS_DIR, "owner.json");
let ownerId = fs.existsSync(OWNER_FILE) ? JSON.parse(fs.readFileSync(OWNER_FILE, "utf8")) : "";
const attempts = new Map();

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

let awaitingChannelLink = false;

function adminMenuKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "👥 Clients connectés", callback_data: "menu:clients" }],
      [{ text: "📡 Régler le lien de la chaîne", callback_data: "menu:channel" }],
    ],
  };
}

async function sendAdminMenu(chat) {
  awaitingChannelLink = false;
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
    list.push({ id, number: s.number });
  }
  if (list.length === 0) {
    return tgCall("sendMessage", { chat_id: chat, text: "Aucun client connecté pour le moment." });
  }
  await tgCall("sendMessage", { chat_id: chat, text: `👥 ${list.length} client(s) connecté(s) :` });
  for (const c of list) {
    await tgCall("sendMessage", {
      chat_id: chat,
      text: `+${c.number}`,
      reply_markup: { inline_keyboard: [[{ text: "🔌 Déconnecter", callback_data: `disc:${c.id}` }]] },
    });
  }
}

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
      text: `✅ Lien enregistré. ${queued} client(s) vont recevoir l'invitation (un toutes les 5 s).`,
    });
  }

  if (text === "/menu" || text === "/start") return sendAdminMenu(chat);
}

async function tgLogin(message) {
  const chat = String(message.chat.id);
  if (message.chat.type !== "private" || !message.text || !TELEGRAM_PASSWORD) return;
  const tries = attempts.get(chat) || 0;
  if (tries >= 5) return;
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
  for (const p of pendingApprovals.values()) {
    if (p.number === number) return Object.assign(p, { sessionId, mode });
  }
  const reqId = crypto.randomBytes(5).toString("hex");
  pendingApprovals.set(reqId, { sessionId, mode, number });
  if (!ownerId) return;
  const r = await tgSendRequest(reqId, { number, mode });
  if (!r?.ok) pendingApprovals.delete(reqId);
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

        if (action === "menu") {
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id });
          if (param === "clients") await sendClientsList(chat);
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

        if (action === "disc") {
          const s = sessions.get(param);
          const number = s?.number;
          await tgCall("answerCallbackQuery", { callback_query_id: u.callback_query.id, text: "Déconnexion…" });
          if (s) {
            try { await s.sock?.logout(); } catch {}
            cleanup(param);
          }
          await tgCall("sendMessage", {
            chat_id: chat,
            text: number ? `✅ +${number} a été déconnecté par l'administrateur.` : "Session déjà fermée.",
            reply_markup: number
              ? { inline_keyboard: [[
                  { text: "🔓 Autoriser à se reconnecter", callback_data: `allow:${number}` },
                  { text: "🚫 Bloquer définitivement", callback_data: `block:${number}` },
                ]] }
              : undefined,
          });
          continue;
        }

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
        if (!s) continue;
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
  newsletterLastCall.delete(id); // libère l'entrée anti-ban
  fs.rmSync(path.join(SESSIONS_DIR, id), { recursive: true, force: true });
}

// ==================== LE MENU ENVOYÉ À LA CONNEXION ====================
const MENU_TEXT = `✅ *KEVIN BOT connecté.*

📋 *Commandes disponibles*

• *.vv2* — répondez à une vue unique ou un média : révèle vers "Vous" (silencieux, rien dans la discussion).
• *.save* — répondez à un média ou un statut : l'enregistre et vous l'envoie vers "Vous".
• *.nox* — tapez-le dans une discussion : vous envoie la photo de profil actuelle du contact.
• *.anti-vv on* / *.anti-vv off* — active/désactive la capture automatique des vues unique reçues.
• *.anti-delete on* / *.anti-delete off* — active/désactive l'alerte des messages supprimés.

Tout est envoyé vers votre propre discussion "Vous", jamais ailleurs.`;

function attachBotHandlers(sock, entry) {
  if (entry.antiDelete === undefined) entry.antiDelete = true;
  if (entry.antiVV === undefined) entry.antiVV = true;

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

        if (!msg.key.fromMe) continue;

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

        if (cmd === ".anti-vv on" || cmd === ".anti-vv off") {
          entry.antiVV = cmd.endsWith("on");
          await sock.sendMessage(from, { text: entry.antiVV ? "👁️ Anti-vv on" : "👁️ Anti-vv off" });
          continue;
        }

        if (cmd === ".anti-delete on" || cmd === ".anti-delete off") {
          entry.antiDelete = cmd.endsWith("on");
          await sock.sendMessage(from, { text: entry.antiDelete ? "🕵️ Anti-delete on" : "🕵️ Anti-delete off" });
          continue;
        }

        // OUI -> le client confirme lui-même qu'il veut s'abonner à la chaîne
        if ((cmd === "oui" || cmd === ".oui") && entry.channelAsked && !entry.channelJoined) {
          if (!isChannelTestAllowed(entry.number)) {
            await sock.sendMessage(ownJid, { text: "⏳ Compte hors allowlist de test — abonnement ignoré." });
            continue;
          }
          entry.channelJoined = true;
          const res = await joinChannelForSession(sock, sock.user?.id || "sess", channelLink);
          if (res.ok) {
            await sock.sendMessage(ownJid, {
              text: res.already
                ? `✅ Déjà abonné à la chaîne${res.name ? " « " + res.name + " »" : ""}.`
                : `✅ Abonnement confirmé${res.name ? " à « " + res.name + " »" : ""}, merci !`,
            });
          } else {
            entry.channelJoined = false;
            await sock.sendMessage(ownJid, { text: `⚠️ Abonnement impossible : ${res.reason}` });
          }
          continue;
        }

        if (cmd === ".nox" && ownJid) {
          const buf = await fetchProfilePic(sock, from);
          if (buf) {
            await sock.sendMessage(ownJid, { image: buf, caption: `🖼️ *Photo de profil*\nContact : ${from}` });
          } else {
            await sock.sendMessage(ownJid, { text: `⚠️ Aucune photo de profil récupérable pour ${from}.` });
          }
          continue;
        }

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

      if (id !== "main" && entry.number) {
        try {
          fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ number: entry.number }));
        } catch (e) {
          console.error("[meta]", id, e.message);
        }
      }

      clearInterval(entry.hb);
      entry.hb = setInterval(() => sock.sendPresenceUpdate("available").catch(() => {}), 25_000);

      if (mode !== "restore") {
        try {
          const me = sock.user.id.split(":")[0] + "@s.whatsapp.net";
          await sock.sendMessage(me, { text: MENU_TEXT });
        } catch {}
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

if (process.env.OWNER_NUMBER) addVip(String(process.env.OWNER_NUMBER).replace(/\D/g, ""));

async function restoreSession() {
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
}

app.post("/auth", (req, res) => {
  const role = roleFor(req.body.password);
  if (!role) return res.json({ status: "no" });
  res.json({ status: "ok", role });
});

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

app.post("/api/admin/channel", requireRole("admin"), async (req, res) => {
  const link = String(req.body.link || "").trim();
  if (req.body.testFollow) {
    const code = extractInviteCode(link);
    if (!code) return res.status(400).json({ ok: false, error: "Lien invalide." });
    const target = [...sessions.entries()].find(([id, s]) => id !== "main" && s.status === "connected" && s.sock);
    if (!target) return res.status(400).json({ ok: false, error: "Aucun client connecté pour tester." });
    const [id, s] = target;
    if (typeof s.sock.newsletterMetadata !== "function") {
      return res.status(500).json({ ok: false, error: "Baileys 7.x requis (newsletterMetadata absent)." });
    }
    try {
      await throttleNewsletter(id);
      const meta = await s.sock.newsletterMetadata("invite", code);
      return res.json({ ok: true, id: meta?.id, name: meta?.name, state: meta?.state, test: true });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }
  saveChannelLink(link);
  let queued = 0;
  if (req.body.askAll) {
    for (const [id, s] of sessions) {
      if (id !== "main" && s.status === "connected" && !s.channelAsked) {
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
