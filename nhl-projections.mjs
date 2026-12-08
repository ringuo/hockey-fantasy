#!/usr/bin/env node
/**
 * nhl-projections.mjs — récupère les statistiques de la LNH et projette les
 * points fantasy pour le reste de la saison. Node 18+, aucune dépendance.
 *
 * Utilisation :
 *   node nhl-projections.mjs --out projections.json          (données réelles)
 *   node nhl-projections.mjs --demo --out projections.json   (données fictives, test hors ligne)
 *
 * Dans ton site : importe { fetchLeague, project } et appelle-les depuis une
 * tâche planifiée (cron) une fois par nuit, puis sers le JSON produit.
 *
 * ⚠ Les adresses d'API ci-dessous n'ont pas pu être testées en direct lors de
 * l'écriture de ce fichier. Vérifie les noms de champs avec une première
 * exécution (voir la fonction normalize*). Rappel : les données de la LNH sont
 * limitées à un usage non commercial sauf licence.
 */
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const WEB = "https://api-web.nhle.com/v1";
const STATS = "https://api.nhle.com/stats/rest/en";

// Même pointage par défaut que le site. Les statistiques supplémentaires sont à 0 : le site les calcule
// avec le pointage de chaque ligue. (SO = bonus de blanchissage, en plus de la victoire : 2 + 3 = 5 points.)
export const DEFAULT_SCORING = { G: 1, A: 1, PPP: 0, SHP: 0, GWG: 0, PM: 0, PIM: 0, S: 0, HIT: 0, BLK: 0, TK: 0, GV: 0, W: 2, SO: 3, L: 0, OTL: 0, V: 0, GA: 0 };
// Statistiques suivies. Les trois premières de chaque groupe sont la base (a, b, c) du format du site.
export const SK_FIELDS = ["g", "a", "s", "ppp", "shp", "gwg", "pm", "pim", "hit", "blk", "tk", "gv"];
export const GL_FIELDS = ["w", "v", "ga", "so", "l", "otl"];

export const CONFIG = {
  priorGames: 10,        // poids de la moyenne du poste (en matchs) pour stabiliser une petite saison
  historyGames: 25,      // poids de l'historique du joueur (3 saisons pondérées), en matchs équivalents
  useGoalieHistory: false, // testé : l'historique n'améliore pas les gardiens (trop variables d'une année à l'autre)
  historyPriorGames: 20, // l'historique lui-même est tiré vers la moyenne du poste (petits échantillons)
  recentPriorGames: 8,   // poids de la forme de la saison face à la forme récente
  recentDays: 21,        // fenêtre de "forme récente"
  minAvailability: 0.3,  // part minimale des matchs d'équipe jouée par un patineur
  maxStartShare: 0.9,    // part maximale des départs d'un gardien
};

export function currentSeasonId(d = new Date()) {
  const y = d.getFullYear(), m = d.getMonth() + 1;
  const start = m >= 9 ? y : y - 1;
  return `${start}${start + 1}`;
}

/* ------------------------------ Récupération ------------------------------ */

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
let lastCall = 0;
// Appels espacés (~250 ms) et, si l'API répond 429 (trop de requêtes), attente de plus en plus longue.
async function getJson(url, tries = 8) {
  for (let t = 1; ; t++) {
    const wait = lastCall + 250 - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    try {
      const r = await fetch(url);
      if (r.status === 429 || r.status >= 500) {
        const ra = Number(r.headers?.get?.("retry-after"));
        const err = new Error(`HTTP ${r.status}`); err.retryMs = (ra > 0 ? ra * 1000 : 3000 * t); throw err;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      if (t >= tries) throw new Error(`${url} -> ${e.message}`);
      const ms = e.retryMs ?? 500 * t;
      if (e.retryMs) console.log(`  L'API demande de ralentir (${e.message}), nouvel essai dans ${Math.round(ms / 1000)} s...`);
      await sleep(ms);
    }
  }
}

// L'API limite maintenant chaque réponse (100 lignes) : on lit page par page jusqu'à la fin.
async function summary(kind, season, extra = "", endpoint = "summary") {
  const exp = encodeURIComponent(`seasonId=${season} and gameTypeId=2${extra}`);
  const sort = encodeURIComponent('[{"property":"playerId","direction":"ASC"}]');
  const PAGE = 100, out = [], seen = new Set();
  for (let start = 0; start < 5000; start += PAGE) {
    const base = `${STATS}/${kind}/${endpoint}?limit=${PAGE}&start=${start}`;
    let j;
    try { j = await getJson(`${base}&sort=${sort}&cayenneExp=${exp}`); }
    catch (e) { if (start > 0) throw e; j = await getJson(`${base}&cayenneExp=${exp}`); } // sans tri si refusé
    const rows = j.data ?? [];
    let fresh = 0;
    for (const r of rows) if (!seen.has(r.playerId)) { seen.add(r.playerId); out.push(r); fresh++; }
    if (rows.length < PAGE || fresh === 0 || (j.total && out.length >= j.total)) break;
  }
  return out;
}

const lastTeam = (s) => String(s ?? "").split(",").pop().trim();
const posGroup = (p) => (p === "G" ? "G" : p === "D" ? "D" : p === "C" ? "C" : "A"); // L et R = ailiers

function normalizeSkater(r, rt = {}) {
  return {
    id: r.playerId, name: r.skaterFullName ?? r.lastName, pos: posGroup(r.positionCode),
    team: lastTeam(r.teamAbbrevs), gp: r.gamesPlayed ?? 0,
    g: r.goals ?? 0, a: r.assists ?? 0, s: r.shots ?? 0,
    ppp: r.ppPoints ?? 0, shp: r.shPoints ?? 0, gwg: r.gameWinningGoals ?? 0, pm: r.plusMinus ?? 0, pim: r.penaltyMinutes ?? 0,
    hit: rt.hits ?? 0, blk: rt.blockedShots ?? 0, tk: rt.takeaways ?? 0, gv: rt.giveaways ?? 0,
  };
}
function normalizeGoalie(r) {
  return {
    id: r.playerId, name: r.goalieFullName ?? r.lastName, pos: "G",
    team: lastTeam(r.teamAbbrevs), gp: r.gamesPlayed ?? 0, gs: r.gamesStarted ?? r.gamesPlayed ?? 0,
    w: r.wins ?? 0, v: r.saves ?? 0, ga: r.goalsAgainst ?? 0,
    so: r.shutouts ?? 0, l: r.losses ?? 0, otl: r.otLosses ?? 0,
  };
}

async function teamGames(tri, season) {
  const j = await getJson(`${WEB}/club-schedule-season/${tri}/${season}`);
  const reg = (j.games ?? []).filter((g) => g.gameType === 2);
  const done = reg.filter((g) => ["OFF", "FINAL"].includes(g.gameState)).length;
  return { played: done, remaining: reg.length - done };
}

export async function fetchLeague(season = currentSeasonId()) {
  const from = new Date(Date.now() - CONFIG.recentDays * 864e5).toISOString().slice(0, 10);
  const recentExp = ` and gameDate>="${from}"`;

  const DEBUG = process.argv.includes("--debug");
  console.log(`Saison ${season} : téléchargement des statistiques...`);
  const [sk, gl] = await Promise.all([summary("skater", season), summary("goalie", season)]);
  console.log(`  ${sk.length} patineurs et ${gl.length} gardiens reçus.`);
  if (DEBUG) { console.log("Exemple patineur brut :", JSON.stringify(sk[0])); console.log("Exemple gardien brut :", JSON.stringify(gl[0])); }
  if (!sk.length || !gl.length) throw new Error(`Aucune statistique reçue pour la saison ${season}. Essaie --season 20252026 pour comparer, ou lance avec --debug.`);
  let skR = [], glR = [];
  try { [skR, glR] = await Promise.all([summary("skater", season, recentExp), summary("goalie", season, recentExp)]); }
  catch (e) { console.warn("Forme récente indisponible, saison seulement :", e.message); }
  // Mises en échec, tirs bloqués, récupérations et pertes de rondelle : rapport « realtime » (facultatif)
  const rtMap = (rows) => new Map(rows.map((r) => [r.playerId, r]));
  let rt = new Map(), rtR = new Map();
  try {
    rt = rtMap(await summary("skater", season, "", "realtime"));
    console.log(`  ${rt.size} patineurs avec mises en échec et tirs bloqués.`);
    if (DEBUG && rt.size) console.log("Exemple realtime brut :", JSON.stringify([...rt.values()][0]));
    try { rtR = rtMap(await summary("skater", season, recentExp, "realtime")); } catch (e) { console.warn("Forme récente (mises en échec, tirs bloqués) indisponible :", e.message); }
  } catch (e) { console.warn("Mises en échec et tirs bloqués indisponibles (ces points seront à 0) :", e.message); }

  const standings = await getJson(`${WEB}/standings/now`);
  const tris = (standings.standings ?? []).map((t) => t.teamAbbrev?.default).filter(Boolean);
  const teams = {};
  console.log(`Calendrier de ${tris.length} équipes...`);
  for (const tri of tris) teams[tri] = await teamGames(tri, season);
  if (DEBUG) console.log("Exemple équipe :", tris[0], JSON.stringify(teams[tris[0]]));
  if (!tris.length) throw new Error("Aucune équipe reçue du classement : impossible de calculer les matchs restants.");

  // Dates de naissance (pour l'âge, utilisé par le calculateur de valeurs dynasty). Facultatif.
  const birth = new Map();
  try {
    const [bs, bg] = await Promise.all([summary("skater", season, "", "bios"), summary("goalie", season, "", "bios")]);
    for (const r of [...bs, ...bg]) if (r.birthDate) birth.set(r.playerId, String(r.birthDate).slice(0, 10));
    console.log(`  ${birth.size} dates de naissance reçues.`);
  } catch (e) { console.warn("Âge indisponible (le calculateur dynasty utilisera l'âge inconnu) :", e.message); }

  const recent = new Map([...skR.map((r) => normalizeSkater(r, rtR.get(r.playerId))), ...glR.map(normalizeGoalie)].map((p) => [p.id, p]));
  const players = [...sk.map((r) => normalizeSkater(r, rt.get(r.playerId))), ...gl.map(normalizeGoalie)]
    .map((p) => ({ ...p, birth: birth.get(p.id) ?? null, recent: recent.get(p.id) ?? null }));
  return { season, players, teams };
}

/* --------------------------------- Modèle --------------------------------- */
/*
 * 1. Taux par match (patineurs) ou par départ (gardiens) de la saison, tirés vers la
 *    moyenne du poste quand l'échantillon est petit (rétrécissement bayésien).
 * 2. Forme récente : même idée, tirée vers le taux de saison. Un échantillon récent
 *    maigre pèse peu, un échantillon plus gros pèse davantage.
 * 3. Matchs attendus = matchs restants de l'équipe × part des matchs/départs joués.
 * 4. Points projetés = taux × pointage × matchs attendus.
 */
const shrink = (total, n, prior, k) => (total + k * prior) / (n + k);

function priors(players, fields, nKey) {
  const out = {};
  for (const pos of ["C", "A", "D", "G"]) {
    const grp = players.filter((p) => p.pos === pos && p[nKey] >= 5);
    const n = grp.reduce((s, p) => s + p[nKey], 0) || 1;
    out[pos] = Object.fromEntries(fields.map((f) => [f, grp.reduce((s, p) => s + (p[f] ?? 0), 0) / n]));
  }
  return out;
}

export function project(league, scoring = DEFAULT_SCORING, cfg = CONFIG) {
  const { players, teams } = league;
  const hist = league.history ?? {}; // { id: {gp,g,a,s} } produit par historique/build-history.mjs
  const skaters = players.filter((p) => p.pos !== "G"), goalies = players.filter((p) => p.pos === "G");
  const pr = { ...priors(skaters, SK_FIELDS, "gp"), G: priors(goalies, GL_FIELDS, "gs").G };

  return players.map((p) => {
    const isG = p.pos === "G";
    const fields = isG ? GL_FIELDS : SK_FIELDS;
    const n = isG ? p.gs : p.gp;
    const t = teams[p.team] ?? { played: 0, remaining: 0 };

    const rate = {};
    for (const f of fields) {
      // Point de départ : historique du joueur (patineurs seulement) sinon moyenne du poste
      // (gardiens : arrêts et buts alloués seulement, MoneyPuck n'a pas les victoires)
      const h = hist[p.id], ok = (!isG || cfg.useGoalieHistory) && h && h.gp > 0 && Number.isFinite(h[f]);
      const base = ok ? shrink(h[f], h.gp, pr[p.pos][f], cfg.historyPriorGames) : pr[p.pos][f];
      const season = shrink(p[f] ?? 0, n, base, ok ? cfg.historyGames : cfg.priorGames);
      const r = p.recent;
      const rn = r ? (isG ? r.gs : r.gp) : 0;
      rate[f] = r && rn > 0 ? shrink(r[f] ?? 0, rn, season, cfg.recentPriorGames) : season;
    }

    // points = somme de (statistique × pointage), pour toutes les statistiques suivies
    const dot = (get) => fields.reduce((t, f) => t + (get(f) || 0) * (scoring[f.toUpperCase()] || 0), 0);
    const perGame = dot((f) => rate[f]);

    const share = t.played > 0 ? n / t.played : 0;
    const avail = isG ? Math.min(Math.max(share, 0), cfg.maxStartShare)
                      : Math.min(Math.max(share, cfg.minAvailability), 1);
    const expectedGames = t.remaining * avail;
    const seasonPoints = dot((f) => p[f]);

    const r1 = (x) => Math.round(x * 10) / 10;
    // Statistiques brutes (a, b, c = buts/passes/tirs ou victoires/arrêts/buts alloués),
    // pour que le site recalcule les points avec son propre pointage.
    const stat = fields.slice(0, 3).map((f) => p[f] ?? 0);
    const rest = fields.map((f) => rate[f] * expectedGames);
    // Autres statistiques (PPP, HIT, BLK, SO...), nommées comme dans le pointage du site
    const r2 = (x) => Math.round(x * 100) / 100;
    const seasonExtra = {}, restExtra = {};
    fields.slice(3).forEach((f, i) => { seasonExtra[f.toUpperCase()] = p[f] ?? 0; restExtra[f.toUpperCase()] = r2(rest[i + 3]); });
    return {
      id: p.id, name: p.name, pos: p.pos, team: p.team, gp: p.gp, birth: p.birth ?? null,
      season: { a: stat[0], b: stat[1], c: stat[2] },
      rest: { a: r1(rest[0]), b: r1(rest[1]), c: r1(rest[2]) },
      seasonExtra, restExtra,
      seasonPoints: r1(seasonPoints), pointsPerGame: Math.round(perGame * 100) / 100,
      remainingTeamGames: t.remaining, expectedGames: r1(expectedGames),
      projectedRest: r1(perGame * expectedGames),
      projectedSeason: r1(seasonPoints + perGame * expectedGames),
    };
  }).sort((a, b) => b.projectedRest - a.projectedRest);
}

/* ------------------------- Données fictives (test) ------------------------- */

export function demoLeague() {
  let seed = 11; const r = (m) => Math.floor((seed = (seed * 16807) % 2147483647) / 2147483647 * m);
  const players = [], teams = {};
  ["MTL", "TOR", "BOS", "EDM", "COL", "VGK"].forEach((tri, ti) => {
    teams[tri] = { played: 30, remaining: 52 };
    const mk = (pos, k) => {
      const gp = 20 + r(11), d = pos === "D";
      const base = { id: ti * 100 + players.length, name: `${tri} ${pos}${k}`, pos, team: tri, gp };
      const rec = { gp: 3 + r(4) };
      const sk = (gpx) => ({ g: Math.round(gpx * (d ? 0.08 : 0.3) * (0.4 + r(12) / 10)), a: Math.round(gpx * (d ? 0.3 : 0.4) * (0.4 + r(12) / 10)), s: Math.round(gpx * (d ? 1.5 : 2.6) * (0.6 + r(8) / 10)) });
      players.push({ ...base, ...sk(gp), recent: { ...rec, ...sk(rec.gp) } });
    };
    ["C", "C", "C", "A", "A", "A", "A", "D", "D", "D"].forEach((pos, k) => mk(pos, k));
    const gs = 15 + r(10), rgs = 2 + r(3);
    const g = (n) => ({ w: Math.round(n * (0.35 + r(30) / 100)), v: Math.round(n * (24 + r(8))), ga: Math.round(n * (2.4 + r(10) / 10)) });
    players.push({ id: ti * 100 + 99, name: `${tri} G1`, pos: "G", team: tri, gp: gs, gs, ...g(gs), recent: { gp: rgs, gs: rgs, ...g(rgs) } });
  });
  return { season: "demo", players, teams };
}

/* ----------------------------------- CLI ----------------------------------- */

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
  const demo = process.argv.includes("--demo");
  const out = arg("--out") ?? "projections.json";
  const league = demo ? demoLeague() : await fetchLeague(arg("--season") ?? undefined);
  // Historique optionnel (historique/build-history.mjs) : --history fichier.json, sinon ./history.json s'il existe
  const histPath = arg("--history") ?? "history.json";
  try {
    const h = JSON.parse(await readFile(histPath, "utf8"));
    league.history = h.players;
    console.log(`Historique chargé : ${Object.keys(h.players).length} joueurs (${histPath}).`);
  } catch { console.log("Aucun historique (history.json absent) : moyenne du poste seulement."); }
  const rows = project(league);
  await writeFile(out, JSON.stringify({ season: league.season, generatedAt: new Date().toISOString(), scoring: DEFAULT_SCORING, players: rows }, null, 2));
  console.log(`${rows.length} joueurs écrits dans ${out}. Top 10 projetés pour le reste de la saison :`);
  rows.slice(0, 10).forEach((p, i) => console.log(`${i + 1}. ${p.name} (${p.pos}, ${p.team}) : ${p.projectedRest} pts, ${p.pointsPerGame} par match`));
}
