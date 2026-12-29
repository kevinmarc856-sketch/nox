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
  Browsers,
} = B;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const SESSIONS_DIR = process.env.SESSIONS_DIR || path.join(__dirname, "sessions");
const logger = pino({ level: "silent" });

fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const sessions = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==================== TELEGRAM : approbation des nouvelles liaisons ====================
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const TELEGRAM_PASSWORD = (process.env.TELEGRAM_PASSWORD || "").trim();
const TG_API = BOT_TOKEN ? `https://api.telegram.org/bot${BOT_TOKEN}` : null;
const pendingApprovals = new Map(); // reqId -> { sessionId, resolveFn }
let tgOffset = 0;

// Numéros qui ont payé (accès illimité)
const VIP_FILE = path.join(SESSIONS_DIR, "vip.json");
const vip = new Set(fs.existsSync(VIP_FILE) ? JSON.parse(fs.readFileSync(VIP_FILE, "utf8")) : []);
function addVip(number) {
  vip.add(number);
  fs.writeFileSync(VIP_FILE, JSON.stringify([...vip]));
}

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

async function tgSendRequest(reqId, { number, mode }) {
  return tgCall("sendMessage", {
    chat_id: ownerId,
    text: `🔔 Quelqu'un veut avoir accès à votre bot.\nNuméro : +${number}\nMode : QR Code\n\nVérifiez le paiement de 500 HTG avant d'approuver (accès illimité).`,
    reply_markup: {
      inline_keyboard: [[
        { text: "✅ Approuver", callback_data: `ok:${reqId}` },
        { text: "❌ Refuser", callback_data: `no:${reqId}` },
      ]],
    },
  });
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
  await tgCall("sendMessage", { chat_id: chat, text: "✅ Vous êtes l'administrateur. Les demandes arriveront ici." });
  for (const [reqId, p] of pendingApprovals) await tgSendRequest(reqId, p);
}

async function tgAskApproval({ sessionId, mode, number }) {
  // Une seule notification par numéro : un nouvel essai met juste la demande à jour
  for (const p of pendingApprovals.values()) {
    if (p.number === number) return Object.assign(p, { sessionId, mode });
  }
  const reqId = crypto.randomBytes(5).toString("hex");
  pendingApprovals.set(reqId, { sessionId, mode, number });
  if (!ownerId) return; // envoyée dès que vous entrez le mot de passe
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

      if (u.message) await tgLogin(u.message);

      if (u.callback_query && String(u.callback_query.from.id) === ownerId) {
        const data = u.callback_query.data || "";
        const [action, reqId] = data.split(":");
        const pending = pendingApprovals.get(reqId);
        await tgCall("answerCallbackQuery", {
          callback_query_id: u.callback_query.id,
          text: action === "ok" ? "Approuvé ✅" : "Refusé ❌",
        });
        if (!pending) continue;
        pendingApprovals.delete(reqId);
        if (action === "ok") addVip(pending.number);
        const s = sessions.get(pending.sessionId);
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
  fs.rmSync(path.join(SESSIONS_DIR, id), { recursive: true, force: true });
}

const MENU_TEXT = `✅ *RUBEN BOT connecté.*

• *.nox* — tapez-le dans une discussion : vous envoie la photo de profil du contact vers "Vous".`;

function attachBotHandlers(sock) {
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" && type !== "append") return;
    for (const msg of messages) {
      try {
        const from = msg.key.remoteJid;
        const text = msg.message?.ephemeralMessage?.message?.extendedTextMessage?.text ||
          msg.message?.extendedTextMessage?.text || msg.message?.conversation || "";
        if (!msg.key.fromMe || !from || !sock.user?.id || text.trim().toLowerCase() !== ".nox") continue;
        const ts = Number(msg.messageTimestamp || 0);
        if (type === "append" && ts && Date.now() / 1000 - ts > 120) continue;
        const me = sock.user.id.split(":")[0] + "@s.whatsapp.net";
        const buf = await fetchProfilePic(sock, from);
        await sock.sendMessage(me, buf
          ? { image: buf, caption: `🖼️ *Photo de profil*\nContact : ${from}` }
          : { text: `⚠️ Aucune photo de profil récupérable pour ${from}.` });
      } catch (err) {
        console.error("[nox]", err.message);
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
    browser: Browsers.android("Chrome"),
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  const entry = sessions.get(id);
  if (!entry) return;
  entry.sock = sock;
  entry.status = "starting";

  sock.ev.on("creds.update", saveCreds);
  attachBotHandlers(sock);

  sock.ev.on("connection.update", async (u) => {
    const { connection, lastDisconnect, qr } = u;
    console.log("[wa]", connection || "-", lastDisconnect?.error?.output?.statusCode || "", lastDisconnect?.error?.message || "");

    if (qr && mode === "qr") {
      entry.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
      entry.status = "qr";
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

      clearInterval(entry.hb);

      if (mode !== "restore") {
        try {
          const me = sock.user.id.split(":")[0] + "@s.whatsapp.net";
          await sock.sendMessage(me, { text: MENU_TEXT });
        } catch {}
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

async function restoreSession() {
  const b64 = process.env.SESSION_ID;
  if (!b64) return;
  const id = "main";
  const dir = path.join(SESSIONS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "creds.json"), Buffer.from(b64.trim(), "base64"));
  sessions.set(id, { status: "connected", mode: "restore" });
  await startSocket(id, { number: null, mode: "restore" });
  console.log("Session restaurée depuis SESSION_ID");
}

app.post("/api/qr", async (req, res) => {
  const number = String(req.body.number || "").replace(/\D/g, "");
  if (number.length < 8 || number.length > 15) {
    return res.status(400).json({ error: "Entrez d'abord votre numéro WhatsApp." });
  }
  try {
    const id = await createSession({ number, mode: "qr" });
    res.json({ id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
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
  console.log("RUBEN BOT en ligne sur le port " + PORT);
  restoreSession().catch((e) => console.error("[restore]", e.message));
  if (!TG_API || !TELEGRAM_PASSWORD) console.error("Ajoutez BOT_TOKEN et TELEGRAM_PASSWORD sur Render.");
  if (TG_API) tgPollLoop();
});
