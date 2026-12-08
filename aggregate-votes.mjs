/*
 * Agrège les votes (Firestore, collection "votes") et produit values.json + les récompenses des votants.
 *
 *   node aggregate-votes.mjs --projections projections.json --out values.json
 *   node aggregate-votes.mjs --demo        (essai avec de faux votes, sans Firebase)
 *   node aggregate-votes.mjs --votes votes.json --no-rewards   (votes lus depuis un fichier)
 *
 * Pour Firestore : variable d'environnement FIREBASE_SERVICE_ACCOUNT (le JSON complet de la clé de service)
 * et le paquet npm "firebase-admin" (installé par le workflow GitHub).
 *
 * values.json est public : il ne contient AUCUN identifiant d'utilisateur.
 */
import { readFile, writeFile } from "node:fs/promises";
import { seedValues, fitStrengths, applyAdjust, ageOf, FIT } from "./values-lib.mjs";

const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
const has = (k) => process.argv.includes(k);

// Règles anti-abus (modifiables)
export const RULES = { minGapMs: 3000, maxPerDay: 100, leftShareMin: 20, leftShareMax: 0.9, agreeMinVotes: 40, agreeMin: 0.52 };
export const LEVELS = [[300, "Directeur du recrutement"], [100, "Dépisteur d’élite"], [25, "Dépisteur"], [0, "Recrue"]];

export function rowsFrom(json) {
  return (json.players ?? []).map((p) => ({
    id: String(p.id), p: p.pos === "G" ? "G" : p.pos === "D" ? "D" : "A",
    ra: p.rest ? p.rest.a : 0, rb: p.rest ? p.rest.b : 0, rc: p.rest ? p.rest.c : 0, rx: p.restExtra || null,
    eg: p.expectedGames, rg: p.remainingTeamGames, ag: ageOf(p.birth), fr: p.rest ? null : p.projectedRest ?? 0,
  }));
}

/* Nettoyage : champs valides, doublons, délai minimal entre votes, plafond par jour. */
export function cleanVotes(votes, known, rules = RULES) {
  const seen = new Set(), byUser = new Map();
  for (const v of [...votes].sort((a, b) => a.at - b.at)) {
    if (!v || !v.uid || !["redraft", "dynasty"].includes(v.mode)) continue;
    const a = String(v.a), b = String(v.b), w = String(v.w);
    if (!(a < b) || !known.has(a) || !known.has(b) || (w !== a && w !== b)) continue;
    const key = `${v.uid}|${v.mode}|${a}|${b}`;
    if (seen.has(key)) continue; seen.add(key);
    (byUser.get(v.uid) ?? byUser.set(v.uid, []).get(v.uid)).push({ uid: v.uid, mode: v.mode, a, b, w, l: String(v.l ?? ""), at: Number(v.at) });
  }
  const kept = [], total = {};
  for (const [uid, list] of byUser) {
    total[uid] = list.length;
    let last = -Infinity; const day = {};
    for (const v of list) {
      const d = new Date(v.at).toISOString().slice(0, 10);
      if (v.at - last < rules.minGapMs) continue;
      if ((day[d] = (day[d] ?? 0) + 1) > rules.maxPerDay) continue;
      last = v.at; kept.push(v);
    }
  }
  return { kept, total };
}

/* Utilisateurs suspects : toujours le même côté de l'écran, ou en désaccord constant avec la foule. */
export function flagUsers(kept, finalValue, rules = RULES) {
  const st = new Map();
  for (const v of kept) {
    const s = st.get(v.uid) ?? st.set(v.uid, { n: 0, left: 0, agree: 0, m: 0 }).get(v.uid);
    s.n++; if (v.l === v.a) s.left++;
    const va = finalValue[v.mode]?.get(v.a), vb = finalValue[v.mode]?.get(v.b);
    if (va != null && vb != null && va !== vb) { s.m++; if ((va > vb) === (v.w === v.a)) s.agree++; }
  }
  const bad = new Set();
  for (const [uid, s] of st) {
    const share = s.left / s.n;
    if (s.n >= rules.leftShareMin && (share > rules.leftShareMax || share < 1 - rules.leftShareMax)) bad.add(uid);
    else if (s.m >= rules.agreeMinVotes && s.agree / s.m < rules.agreeMin) bad.add(uid);
  }
  return bad;
}

export function aggregate(votes, rows, now = Date.now()) {
  const known = new Set(rows.map((r) => r.id));
  const seeds = { redraft: seedValues(rows, { mode: "redraft" }), dynasty: seedValues(rows, { mode: "dynasty" }) };
  const { kept, total } = cleanVotes(votes, known);
  const fit = (list) => Object.fromEntries(["redraft", "dynasty"].map((m) => [m, fitStrengths(list.filter((v) => v.mode === m), seeds[m])]));
  let f = fit(kept);
  const finalOf = (f) => Object.fromEntries(Object.keys(f).map((m) => [m, applyAdjust(seeds[m], f[m].adj)]));
  const bad = flagUsers(kept, finalOf(f));
  const good = kept.filter((v) => !bad.has(v.uid));
  if (bad.size) f = fit(good);
  const accepted = {};
  for (const v of good) accepted[v.uid] = (accepted[v.uid] ?? 0) + 1;
  return {
    values: { updatedAt: new Date(now).toISOString(), params: { S: FIT.S, SIGMA: FIT.SIGMA }, votes: { redraft: f.redraft.used, dynasty: f.dynasty.used }, theta: { redraft: f.redraft.adj, dynasty: f.dynasty.adj } },
    rewards: Object.fromEntries(Object.keys(total).map((uid) => [uid, rewardOf(accepted[uid] ?? 0, total[uid])])),
    flagged: bad.size,
  };
}
export function rewardOf(accepted, total) {
  return { accepted, total, level: LEVELS.find(([n]) => accepted >= n)[1], creditDays: Math.min(60, Math.floor(accepted / 100) * 7) };
}

/* ------------------------------- Firestore ------------------------------- */
async function openDb() {
  const { default: admin } = await import("firebase-admin");
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new Error("FIREBASE_SERVICE_ACCOUNT est vide : ajoute la clé de service dans les secrets GitHub.");
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  return admin.firestore();
}
async function readVotes(db) {
  const out = []; let last = null;
  for (;;) {
    let q = db.collection("votes").orderBy("at").limit(5000);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    snap.docs.forEach((d) => { const x = d.data(); out.push({ ...x, at: x.at && x.at.toMillis ? x.at.toMillis() : Number(x.at) }); });
    if (snap.size < 5000) break;
    last = snap.docs[snap.docs.length - 1];
  }
  return out;
}
async function writeRewards(db, rewards) {
  const entries = Object.entries(rewards);
  for (let i = 0; i < entries.length; i += 400) {
    const batch = db.batch();
    for (const [uid, r] of entries.slice(i, i + 400)) batch.set(db.collection("rewards").doc(uid), { ...r, updatedAt: Date.now() });
    await batch.commit();
  }
}

/* ---------------------------------- Démo ---------------------------------- */
export function demoVotes(rows, seed0 = 3) {
  let s = seed0; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const truth = new Map(), base = seedValues(rows, { mode: "dynasty" });
  rows.forEach((r) => truth.set(r.id, Math.log(base.get(r.id)) + (rnd() - 0.5) * 1.2)); // vérité cachée : écart autour du départ
  const ids = rows.map((r) => r.id), votes = []; let t = Date.UTC(2026, 11, 1);
  const cast = (uid, mode, kind) => {
    for (let k = 0; k < 60; k++) {
      let a = ids[Math.floor(rnd() * ids.length)], b = ids[Math.floor(rnd() * ids.length)]; if (a === b) continue;
      const left = rnd() < 0.5 ? a : b; if (a > b) [a, b] = [b, a];
      let w;
      if (kind === "honest") w = rnd() < 1 / (1 + Math.exp(-(1.5 * (truth.get(a) - truth.get(b))))) ? a : b;
      else if (kind === "random") w = rnd() < 0.5 ? a : b;
      else w = left; // robot : choisit toujours le côté gauche
      votes.push({ uid, mode, a, b, w, l: left, at: (t += 4000 + Math.floor(rnd() * 3000)) });
    }
  };
  for (let u = 0; u < 120; u++) cast("h" + u, "dynasty", "honest");
  for (let u = 0; u < 4; u++) cast("rand" + u, "dynasty", "random");
  for (let u = 0; u < 3; u++) cast("bot" + u, "dynasty", "bot");
  return { votes, truth, base };
}

/* ----------------------------------- CLI ----------------------------------- */
if (process.argv[1] && import.meta.url === (await import("node:url")).pathToFileURL(process.argv[1]).href) {
  const rows = rowsFrom(JSON.parse(await readFile(arg("--projections") ?? "projections.json", "utf8")));
  if (!rows.length) throw new Error("projections.json est vide ou illisible.");
  let votes, db = null;
  if (has("--demo")) votes = demoVotes(rows).votes;
  else if (arg("--votes")) votes = JSON.parse(await readFile(arg("--votes"), "utf8"));
  else { db = await openDb(); votes = await readVotes(db); }
  const res = aggregate(votes, rows);
  const out = arg("--out") ?? "values.json";
  await writeFile(out, JSON.stringify(res.values));
  console.log(`${votes.length} votes lus, ${res.values.votes.redraft} redraft et ${res.values.votes.dynasty} dynasty retenus, ${res.flagged} utilisateur(s) écarté(s). -> ${out}`);
  if (db && !has("--no-rewards")) { await writeRewards(db, res.rewards); console.log(`${Object.keys(res.rewards).length} récompenses mises à jour.`); }
}
