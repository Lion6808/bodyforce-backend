// Lancer : npm test (pas "node --test" seul : il exécuterait aussi test-intratone-sync.js, une vraie synchro)
const test = require("node:test");
const assert = require("node:assert");
const { parseEventsHTML, collectNewEvents, readSeveralTimes, summarize, newRows, buildSyncPush } = require("./intratone-sync");

const row = (icon, date, badge) =>
  `<tr><td><img src="${icon}"></td><td>${date}</td><td>Porte</td><td>${badge}</td><td>Nom</td></tr>`;
const parse = (...rows) => parseEventsHTML(JSON.stringify({ html: "<table>" + rows.join("") + "</table>" }));

test("heure de Paris convertie en UTC autour du changement d'heure", () => {
  const ev = parse(
    row("ok.gif", "24/10/26 18:00", "A"), // été : UTC+2
    row("ok.gif", "26/10/26 18:00", "B"), // hiver : UTC+1 (avant : +2 jusqu'au 31/10)
    row("ok.gif", "30/03/26 18:00", "C"), // été depuis le 29/03 (avant : +1 jusqu'au 31/03)
    row("ok.gif", "15/01/26 08:05", "D")
  );
  assert.deepStrictEqual(ev.map((e) => e.timestamp), [
    "2026-10-24T16:00:00.000Z",
    "2026-10-26T17:00:00.000Z",
    "2026-03-30T16:00:00.000Z",
    "2026-01-15T07:05:00.000Z",
  ]);
});

test("ko.png = refusé, toute autre icône = accepté", () => {
  const ev = parse(row("ko.png", "15/01/26 08:05", "A"), row("ok.gif", "15/01/26 08:06", "B"));
  assert.deepStrictEqual(ev.map((e) => [e.badgeId, e.accepte]), [["A", false], ["B", true]]);
});

// Liste fictive : un passage par minute, du plus récent (n = 0) au plus ancien
const T0 = Date.UTC(2026, 11, 16, 20, 0);
const evt = (n) => ({ badgeId: `B${n}`, timestamp: new Date(T0 - n * 60000).toISOString(), accepte: true });
const list = (total) => {
  const calls = [];
  const fetchPage = async (page) => {
    calls.push(page);
    const start = Math.min((page - 1) * 25, Math.max(0, total - 25));
    return Array.from({ length: Math.min(25, total) }, (_, i) => evt(start + i));
  };
  return { calls, fetchPage };
};

test("une seule page lue quand elle rejoint le dernier passage connu", async () => {
  const { calls, fetchPage } = list(500);
  assert.strictEqual((await collectNewEvents(fetchPage, evt(10).timestamp)).length, 25);
  assert.deepStrictEqual(calls, [1]);
});

test("remonte les pages jusqu'au dernier passage connu, sans reprendre les plus anciens", async () => {
  const { calls, fetchPage } = list(500);
  const ev = await collectNewEvents(fetchPage, evt(60).timestamp);
  assert.deepStrictEqual(calls, [1, 2, 3]);
  assert.deepStrictEqual(ev.map((e) => e.badgeId), Array.from({ length: 61 }, (_, i) => `B${i}`));
});

test("s'arrête en fin de liste et au nombre maximal de pages", async () => {
  const short = list(40);
  assert.strictEqual((await collectNewEvents(short.fetchPage, evt(9999).timestamp)).length, 40);
  const long = list(5000);
  await collectNewEvents(long.fetchPage, evt(4000).timestamp, 4);
  assert.deepStrictEqual(long.calls, [1, 2, 3, 4]);
});

test("une page illisible fait échouer le run", async () => {
  const { fetchPage } = list(500);
  await assert.rejects(collectNewEvents(async (p) => (p === 2 ? [] : fetchPage(p)), evt(60).timestamp), /page 2/);
});

test("plusieurs lectures : un passage arrivé tard est enregistré dans le même run", async () => {
  const pauses = [];
  const inserted = [];
  const reads = [[evt(5)], [evt(5)], [evt(1), evt(5)]];
  const total = await readSeveralTimes(
    [180, 300, 480],
    async () => reads.shift(),
    async (events) => inserted.push(events.length),
    async (ms) => pauses.push(ms / 1000)
  );
  assert.deepStrictEqual(pauses, [180, 120, 180]);
  assert.deepStrictEqual(inserted, [1, 1, 2]);
  assert.strictEqual(total, 2);
});

test("bilan : passages, sorties et refus arrivés après le dernier passage connu", () => {
  const at = (min) => new Date(Date.UTC(2026, 11, 17, 18, min)).toISOString();
  const events = [
    { badgeId: "A", timestamp: at(0), accepte: true }, // déjà en base
    { badgeId: "B", timestamp: at(5), accepte: true },
    { badgeId: "B", timestamp: at(5), accepte: true }, // relu à la lecture suivante
    { badgeId: "C", timestamp: at(6), accepte: false },
    { badgeId: "D", timestamp: at(7), accepte: false },
    { badgeId: "D", timestamp: at(7), accepte: true }, // même minute : accepté
    { badgeId: null, timestamp: at(8), accepte: true },
  ];
  assert.deepStrictEqual(summarize(events, at(0)), { passages: 2, sorties: 1, refus: 1 });
  assert.deepStrictEqual(summarize([], at(0)), { passages: 0, sorties: 0, refus: 0 });
});

test("notification de bilan : titre, passages du plus récent au plus ancien, refus signalés", () => {
  const at = (min) => new Date(Date.UTC(2026, 11, 17, 17, min)).toISOString(); // 18h en hiver à Paris
  const events = [
    { badgeId: "A", timestamp: at(0), accepte: true }, // déjà en base
    { badgeId: "B", timestamp: at(5), accepte: true },
    { badgeId: "C", timestamp: at(39), accepte: false },
    { badgeId: null, timestamp: at(20), accepte: true },
  ];
  const rows = newRows(events, at(0));
  assert.deepStrictEqual(rows.map((r) => r.timestamp), [at(39), at(20), at(5)]);
  const names = new Map([[`B|${at(5)}`, "Jean Dupont"]]);
  const push = buildSyncPush({ ok: true, counts: summarize(events, at(0)), rows, names });
  assert.strictEqual(push.title, "Synchronisation : 1 passage, 1 sortie, 1 refus");
  assert.strictEqual(push.body, "18:39 Badge inconnu (refusé)\n18:05 Jean Dupont");
  assert.strictEqual(push.data.url, "/planning");
});

test("notification de bilan : rien de nouveau, échec, liste limitée à 8", () => {
  assert.strictEqual(buildSyncPush({ ok: true, counts: { passages: 0, sorties: 0, refus: 0 } }).body, "Aucun nouveau passage");
  const ko = buildSyncPush({ ok: false, error: "Login HTTP 403" });
  assert.deepStrictEqual([ko.title, ko.body], ["Synchronisation échouée", "Login HTTP 403"]);
  const rows = Array.from({ length: 11 }, (_, i) => ({ badgeId: `X${i}`, timestamp: new Date(Date.UTC(2026, 11, 17, 17, 59 - i)).toISOString(), accepte: true }));
  const body = buildSyncPush({ ok: true, counts: { passages: 11, sorties: 0, refus: 0 }, rows }).body.split("\n");
  assert.strictEqual(body.length, 9);
  assert.strictEqual(body[8], "et 3 autres");
});

test("notification entre deux lectures : titre « en cours »", () => {
  const rows = [{ badgeId: "B", timestamp: new Date(Date.UTC(2026, 11, 17, 17, 5)).toISOString(), accepte: true }];
  const push = buildSyncPush({ ok: true, progress: true, counts: { passages: 1, sorties: 0, refus: 0 }, rows });
  assert.strictEqual(push.title, "Synchronisation en cours : 1 passage");
  assert.strictEqual(push.body, "18:05 Badge inconnu");
});
