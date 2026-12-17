// 🔹 Fichier: intratone-sync.js
// Type: Node.js
// Dossier: /
// Date: 2026-01-27
// Description: Synchronisation automatique Intratone → Supabase (CRON-ready)

const https = require("https");

// --- Configuration (variables d'environnement) ---
const INTRATONE = {
  identifiant: process.env.INTRATONE_EMAIL || "",
  mdp: process.env.INTRATONE_PASSWORD || "",
  device: process.env.INTRATONE_DEVICE || "0d24dac0-647c-4853-bfab-deda515fd2a4",
  installationId: process.env.INTRATONE_INSTALLATION_ID || "114449",
  recupId: process.env.INTRATONE_RECUP_ID || "91857",
  host: "www.intratone.info",
};

const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_KEY = process.env.SUPABASE_KEY || "";

// Lectures de la liste, en secondes après "Récupérer" : la centrale répond en un temps
// variable, et relire le site ne la sollicite pas. Le run doit finir avant les 10 minutes
// du bouton de l'appli : un nouveau lancement annule celui en cours.
const READ_AT_S = (process.env.INTRATONE_READ_AT_S || "180,300,480").split(",").map(Number);
// Garde-fou de lecture : 40 pages = 1 000 événements
const MAX_PAGES = parseInt(process.env.INTRATONE_MAX_PAGES || "40", 10);
const BACKFILL_PAGES = parseInt(process.env.INTRATONE_BACKFILL_PAGES || "0", 10);

// --- Helpers HTTP ---
function httpsRequest(options, postData) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        })
      );
    });
    req.on("error", reject);
    req.setTimeout(30000, () => req.destroy(new Error("timeout")));
    if (postData) req.write(postData);
    req.end();
  });
}

function parseCookies(headers) {
  const cookies = {};
  for (const sc of headers["set-cookie"] || []) {
    const m = sc.match(/^([^=]+)=([^;]*)/);
    if (m) cookies[m[1]] = m[2];
  }
  return cookies;
}

function toCookieStr(obj) {
  return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join("; ");
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function log(msg) {
  console.log(`[Intratone Sync] ${msg}`);
}

function intratonePost(session, path, body) {
  body = body || `SID=${session.sid}`;
  return httpsRequest(
    {
      hostname: INTRATONE.host,
      path: `${path}?SID=${session.sid}`,
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "Content-Length": Buffer.byteLength(body),
        Cookie: toCookieStr(session.cookies),
        token: session.jwt,
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36",
        "X-Requested-With": "XMLHttpRequest",
        Accept: "*/*",
        Origin: "https://www.intratone.info",
        Referer: "https://www.intratone.info/fr/",
      },
    },
    body
  );
}

// --- Étape 1 : Login ---
async function login() {
  const body = new URLSearchParams({
    identifiant: INTRATONE.identifiant,
    mdp: INTRATONE.mdp,
    device: INTRATONE.device,
  }).toString();

  const res = await httpsRequest(
    {
      hostname: INTRATONE.host,
      path: "/fr/connexion.php",
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(body),
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36",
        Accept: "application/json, text/plain, */*",
        Origin: "https://www.intratone.info",
        Referer: "https://www.intratone.info/fr/",
      },
    },
    body
  );

  if (res.status !== 200) throw new Error(`Login HTTP ${res.status}`);

  const cookies = parseCookies(res.headers);
  const sid = cookies.PHPSESSID || cookies.Intratoneinfo;
  if (!sid) throw new Error(`Pas de session obtenue lors du login.`);

  let jwt = "";
  try {
    const loginJson = JSON.parse(res.body.toString("utf-8"));
    jwt = loginJson.session?.jwt || "";
  } catch {}

  const allCookies = {
    lng: "%2Ffr%2F",
    PHPSESSID: sid,
    Intratoneinfo: sid,
    ...cookies,
  };

  log(`Connecté (SID: ${sid.substring(0, 10)}...)`);
  return { sid, jwt, cookies: allCookies };
}

// --- Étape 2 : Initialiser la session ---
async function initSession(session) {
  await intratonePost(session, "/fr/data/connect.php");
  const evtsBody = `id=${INTRATONE.installationId}&SID=${session.sid}`;
  const evtsRes = await intratonePost(session, "/fr/data/events/evts.php", evtsBody);
  const evtsText = evtsRes.body.toString("utf-8");

  if (evtsRes.status !== 200 || evtsText.includes('"type":-1')) {
    throw new Error(`events/evts.php échoué`);
  }
  log("Module événements ouvert");
}

// --- Étape 3 : Déclencher la récupération ---
async function triggerRecup(session) {
  const body = `id=${INTRATONE.recupId}`;
  const res = await intratonePost(session, "/fr/data/events/evts_recup.php", body);
  const text = res.body.toString("utf-8");

  if (res.status === 200 && !text.includes('"type":-1')) {
    log("Récupération déclenchée depuis la centrale");
    return true;
  }
  log(`Avertissement evts_recup: ${text.substring(0, 100)}`);
  return false;
}

// --- Étape 4 : Rafraîchir le buffer ---
async function refreshEventsBuffer(session) {
  const res = await intratonePost(session, "/fr/data/events/evts_infos.php");
  const text = res.body.toString("utf-8");

  if (res.status === 200 && !text.includes('"type":-1')) {
    log("Buffer serveur actualisé (evts_infos OK)");
    return true;
  }
  return false;
}

// --- Étape 5 : Lister les événements ---
async function fetchEventsPage(session, page) {
  // epag=1 explicite : sans lui, Intratone renvoie la dernière page consultée dans la session
  const body = `epag=${page}&SID=${session.sid}`;
  const res = await intratonePost(session, "/fr/data/events/evts_list.php", body);
  if (res.status !== 200) throw new Error(`evts_list page ${page} HTTP ${res.status}`);
  return parseEventsHTML(res.body.toString("utf-8"));
}

// Remonte la liste (25 événements par page, du plus récent au plus ancien) jusqu'au
// dernier passage déjà enregistré. Une page illisible fait échouer le run AVANT toute
// insertion : sinon le repère avancerait et le trou ne serait jamais comblé.
async function collectNewEvents(fetchPage, lastKnown, maxPages = MAX_PAGES) {
  const events = await fetchPage(1);
  if (!lastKnown || !events.length) return events;

  const limit = new Date(lastKnown).getTime();
  const time = (e) => new Date(e.timestamp).getTime();
  const key = (e) => `${e.badgeId}|${e.timestamp}|${e.accepte}`;
  const seen = new Set(events.map(key));
  let current = events;

  for (let page = 2; Math.min(...current.map(time)) > limit; page++) {
    if (page > maxPages) {
      log(`ATTENTION: ${maxPages} pages lues sans rejoindre le dernier passage connu, passages manquants possibles`);
      break;
    }
    current = await fetchPage(page);
    if (!current.length) throw new Error(`evts_list page ${page} vide ou illisible`);
    // Au-delà de la fin, Intratone renvoie des lignes déjà lues
    const fresh = current.filter((e) => !seen.has(key(e)));
    if (!fresh.length) break;
    fresh.forEach((e) => seen.add(key(e)));
    // Les plus anciens sont déjà en base, ou en ont été retirés volontairement
    events.push(...fresh.filter((e) => time(e) >= limit));
  }
  return events;
}

async function fetchLastKnownTimestamp() {
  const rows = await supabaseGet(
    "presences",
    `select=timestamp&timestamp=lte.${encodeURIComponent(new Date().toISOString())}&order=timestamp.desc&limit=1`
  );
  return rows[0]?.timestamp || null;
}

// Décalage de Paris (minutes) à un instant donné : heure d'été du dernier dimanche
// de mars au dernier dimanche d'octobre, pas d'avril à octobre.
const parisOffsetFmt = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Paris", timeZoneName: "longOffset" });
function parisOffsetMinutes(ms) {
  const tz = parisOffsetFmt.formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName").value;
  const m = tz.match(/([+-])(\d{2}):(\d{2})/); // "GMT+02:00" ("GMT" seul = +0)
  return m ? (m[1] === "-" ? -1 : 1) * (parseInt(m[2]) * 60 + parseInt(m[3])) : 0;
}

// Heure affichée par Intratone (heure de Paris) -> Date UTC
function parisToUtc(yr, mo, dy, hr, mi) {
  const asUtc = Date.UTC(yr, mo - 1, dy, hr, mi, 0);
  // Deuxième passe : corrige l'estimation quand le changement d'heure tombe entre les deux
  const first = asUtc - parisOffsetMinutes(asUtc) * 60000;
  return new Date(asUtc - parisOffsetMinutes(first) * 60000);
}

// --- Étape 6 : Parser le HTML ---
function parseEventsHTML(rawJson) {
  let html = "";
  try {
    const json = JSON.parse(rawJson);
    html = json.html || "";
  } catch {
    html = rawJson;
  }
  if (!html) return [];

  const events = [];
  const rows = html.split(/<tr[\s>]/i).slice(1);
  for (const row of rows) {
    if (row.includes("<th")) continue;

    const tds = [];
    const tdRegex = /<td[^>]*>([\s\S]*?)(?:<\/td>|<\\\/td>)/gi;
    let match;
    while ((match = tdRegex.exec(row)) !== null) tds.push(match[1]);
    if (tds.length < 5) continue;

    const badgeId = tds[3].replace(/<[^>]*>/g, "").replace(/\\n/g, "").trim();
    const dateRaw = tds[1].replace(/<[^>]*>/g, "").replace(/\\n/g, "").replace(/\\\//g, "/").trim();

    const dateParts = dateRaw.match(/(\d{2})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2})/);
    if (!dateParts) continue;
    const [, day, month, year, hour, minute] = dateParts;
    const fullDate = parisToUtc(
      parseInt(`20${year}`), parseInt(month), parseInt(day), parseInt(hour), parseInt(minute)
    );
    if (isNaN(fullDate.getTime())) continue;

    // Colonne 1 : icône du lecteur — ok.gif = accès ouvert, ko.png = badge refusé.
    // Seul ko.png explicite vaut refus (une icône inconnue ne doit pas tout marquer refusé).
    const accepte = !/ko\.png/i.test(tds[0]);

    events.push({
      badgeId,
      timestamp: fullDate.toISOString(),
      name: tds[4].replace(/<[^>]*>/g, "").replace(/\\n/g, "").trim() || null,
      accepte,
    });
  }
  return events;
}

// --- Helpers Supabase REST ---
function supabaseRestRequest(method, path, queryString, body) {
  const parsedUrl = new URL(SUPABASE_URL);
  const restPath =
    parsedUrl.pathname.replace(/\/+$/, "") + "/rest/v1/" + path + (queryString ? "?" + queryString : "");
  const payload = body ? JSON.stringify(body) : undefined;
  return httpsRequest(
    {
      hostname: parsedUrl.hostname,
      path: restPath,
      method,
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        Accept: "application/json",
        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
      },
    },
    payload
  );
}

async function supabaseGet(table, queryString) {
  const res = await supabaseRestRequest("GET", table, queryString);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Supabase GET ${table} HTTP ${res.status}: ${res.body.toString("utf-8").substring(0, 200)}`);
  }
  return JSON.parse(res.body.toString("utf-8"));
}

// --- Bilan du run dans intratone_sync (lu par l'appli : notification de fin) ---
// Ne fait jamais échouer la synchro : le bilan est un plus, les passages passent avant.
const MANUAL_WINDOW_MS = 5 * 60 * 1000;

async function writeRunStatus(fields) {
  try {
    const res = await supabaseRestRequest("PATCH", "intratone_sync", "id=eq.1", fields);
    if (res.status < 200 || res.status >= 300) log(`Bilan non enregistré : HTTP ${res.status}`);
  } catch (err) {
    log(`Bilan non enregistré : ${err.message}`);
  }
}

async function markRunStart() {
  let manual = false;
  try {
    const [row] = await supabaseGet("intratone_sync", "select=last_requested_at&id=eq.1");
    manual = !!row && Date.now() - new Date(row.last_requested_at).getTime() < MANUAL_WINDOW_MS;
  } catch (err) {
    log(`Origine du lancement inconnue : ${err.message}`);
  }
  log(`Lancement ${manual ? "manuel (bouton)" : "planifié"}`);
  await writeRunStatus({
    run_started_at: new Date().toISOString(),
    run_finished_at: null,
    run_manual: manual,
    run_ok: null,
    run_passages: null,
    run_sorties: null,
    run_refus: null,
    run_error: null,
  });
}

// Compte ce qui est arrivé après le dernier passage déjà en base (même clé que l'upsert).
function summarize(events, lastKnown) {
  const limit = lastKnown ? new Date(lastKnown).getTime() : -Infinity;
  const rows = new Map();
  for (const e of events) {
    if (new Date(e.timestamp).getTime() <= limit) continue;
    const key = `${e.badgeId}|${e.timestamp}`;
    const prev = rows.get(key);
    rows.set(key, { badgeId: e.badgeId, accepte: (prev && prev.accepte) || e.accepte });
  }
  const out = { passages: 0, sorties: 0, refus: 0 };
  for (const r of rows.values()) {
    if (!r.badgeId) out.sorties++;
    else if (r.accepte) out.passages++;
    else out.refus++;
  }
  return out;
}

// --- Étape 7 : Supabase ---
async function insertToSupabase(events) {
  if (!events.length) {
    log("Aucun événement à insérer");
    return { inserted: 0 };
  }
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    log("ERREUR: SUPABASE_URL ou SUPABASE_KEY non configuré !");
    log(`  SUPABASE_URL: ${SUPABASE_URL ? "OK (" + SUPABASE_URL.substring(0, 30) + "...)" : "VIDE"}`);
    log(`  SUPABASE_KEY: ${SUPABASE_KEY ? "OK (" + SUPABASE_KEY.substring(0, 10) + "...)" : "VIDE"}`);
    // Échec franc : le CRON doit passer en rouge sur Render, pas rester vert
    throw new Error("SUPABASE_URL ou SUPABASE_KEY non configuré");
  }

  // Dédupliquer par badgeId+timestamp (PostgreSQL refuse les doublons internes au même batch)
  // (deux lectures dans la même minute : acceptée si l'une des deux l'a été)
  const seen = new Map();
  const batch = [];
  for (const e of events) {
    const key = `${e.badgeId}|${e.timestamp}`;
    const prev = seen.get(key);
    if (prev) {
      prev.accepte = prev.accepte || e.accepte;
    } else {
      const row = { badgeId: e.badgeId, timestamp: e.timestamp, accepte: e.accepte };
      seen.set(key, row);
      batch.push(row);
    }
  }
  if (batch.length < events.length) {
    log(`${events.length - batch.length} doublons internes retirés du batch`);
  }
  const payload = JSON.stringify(batch);
  const parsedUrl = new URL(SUPABASE_URL);
  const restPath = parsedUrl.pathname.replace(/\/+$/, "") + "/rest/v1/presences";

  log(`Insertion Supabase: ${batch.length} événements vers ${parsedUrl.hostname}${restPath}`);

  const res = await httpsRequest(
    {
      hostname: parsedUrl.hostname,
      path: restPath + "?on_conflict=badgeId,timestamp",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
    },
    payload
  );

  const responseBody = res.body.toString("utf-8");
  if (res.status < 200 || res.status >= 300) {
    log(`ERREUR Supabase HTTP ${res.status}: ${responseBody.substring(0, 300)}`);
    throw new Error(`Insertion Supabase refusée (HTTP ${res.status})`);
  }

  log(`Supabase HTTP ${res.status} OK`);
  return { inserted: batch.length };
}

// --- Rattrapage des passages refusés sur les pages 2..N de la liste ---
// N'envoie QUE les refusés : l'upsert passe accepte=false sur la ligne existante
// (ou l'ajoute, sans effet sur les stats). Les acceptés ne sont jamais renvoyés,
// pour ne pas réinsérer d'anciens passages supprimés volontairement.
async function backfillRefused(session, maxPages) {
  log(`Rattrapage des refus : pages 2 à ${maxPages}`);
  const refused = [];
  let scanned = 0;
  for (let page = 2; page <= maxPages; page++) {
    const res = await intratonePost(session, "/fr/data/events/evts_list.php", `epag=${page}&SID=${session.sid}`);
    if (res.status !== 200) {
      log(`Rattrapage : page ${page} HTTP ${res.status}, arrêt`);
      break;
    }
    const events = parseEventsHTML(res.body.toString("utf-8"));
    if (!events.length) {
      log(`Rattrapage : page ${page} vide, fin de liste`);
      break;
    }
    scanned += events.length;
    refused.push(...events.filter((e) => !e.accepte));
    await wait(300);
  }
  log(`Rattrapage : ${scanned} événements lus, ${refused.length} refusé(s)`);
  if (refused.length) {
    const r = await insertToSupabase(refused);
    log(`Rattrapage : ${r.inserted} refus enregistrés`);
  }
}

// Enregistre à chaque lecture. Tout est renvoyé à chaque fois (upsert), car deux passages
// du même badge dans la même minute, l'un refusé l'autre accepté, doivent rester fusionnés.
async function readSeveralTimes(readAt, read, insert, pause = wait) {
  const seen = new Set();
  let elapsed = 0;
  for (const at of readAt) {
    if (at > elapsed) {
      log(`Attente de ${at - elapsed}s...`);
      await pause((at - elapsed) * 1000);
      elapsed = at;
    }
    const events = await read();
    const before = seen.size;
    events.forEach((e) => seen.add(`${e.badgeId}|${e.timestamp}`));
    log(`Lecture à ${at}s : ${events.length} événements, ${seen.size - before} pas encore lus dans ce run`);
    if (events.length) await insert(events);
  }
  return seen.size;
}

// --- Orchestrateur principal ---
async function syncIntratone() {
  log("========== Début synchronisation ==========");
  await markRunStart();
  try {
    const session = await login();
    await initSession(session);

    const lastKnown = await fetchLastKnownTimestamp();
    log(`Dernier passage déjà enregistré : ${lastKnown || "aucun"}`);

    const recupOk = await triggerRecup(session);
    const read = async () => {
      await refreshEventsBuffer(session);
      return collectNewEvents((page) => fetchEventsPage(session, page), lastKnown);
    };
    const received = [];
    const insert = (events) => {
      received.push(...events);
      return insertToSupabase(events);
    };
    const total = await readSeveralTimes(recupOk ? READ_AT_S : [0], read, insert);

    // Rattrapage ponctuel des refus anciens : INTRATONE_BACKFILL_PAGES=N
    // (variable à poser le temps d'un run puis à retirer sur Render)
    if (BACKFILL_PAGES > 1) await backfillRefused(session, BACKFILL_PAGES);

    const counts = summarize(received, lastKnown);
    log(`Bilan : ${counts.passages} passages, ${counts.sorties} sorties, ${counts.refus} refus`);
    await writeRunStatus({
      run_finished_at: new Date().toISOString(),
      run_ok: true,
      run_passages: counts.passages,
      run_sorties: counts.sorties,
      run_refus: counts.refus,
    });

    log("========== Fin synchronisation ==========");
    return { success: true, events: total };
  } catch (err) {
    log(`ERREUR: ${err.message}`);
    await writeRunStatus({ run_finished_at: new Date().toISOString(), run_ok: false, run_error: err.message.substring(0, 300) });
    return { success: false, error: err.message };
  }
}


// --- Execution automatique ---
if (require.main === module) {
  syncIntratone()
    .then((res) => {
      if (res.success) {
        console.log("✅ Synchronisation réussie");
        process.exit(0);
      } else {
        console.error("❌ Échec de la synchronisation:", res.error);
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error("💥 Erreur fatale:", err);
      process.exit(1);
    });
}



// --- Export pour CRON ---
module.exports = { syncIntratone, parseEventsHTML, collectNewEvents, readSeveralTimes, summarize };
