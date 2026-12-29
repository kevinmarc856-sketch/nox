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
// Seuls ces numéros (indicatif + numéro, sans + ni espaces) peuvent déclencher
// un test/follow automatique de la chaîne. Vide = tout le monde (comportement actuel).
// Renseigne via variable d'environnement CHANNEL_TEST_ALLOWLIST="50932969900,50941719673"
// ou laisse vide pour désactiver la restriction.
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
    // Si le compte est déjà abonné, on ne refait rien (évite les appels inutiles)
    if (meta.state === "FOLLOW" || meta.subscriberCount !== undefined && meta.state === "FOLLOW") {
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
        "\n\nRépondez *OUI* ici (dans cette discussion) pour confirmer — je m'abonnerai pour vous, automatiquement.",
    });
  } catch (e) {
    console.error("[channel-invite]", e.message);
  }
}, 5000);