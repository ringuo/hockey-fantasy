/*
 * Valeurs d'échange des joueurs (Ligue Fantôme).
 *
 * Le bloc entre "#region seed" et "#endregion" est copié tel quel dans index.html
 * (le site et le script de votes calculent donc exactement les mêmes valeurs de départ).
 *
 * Valeur de départ = points au-dessus du joueur de remplacement de son poste, selon le pointage :
 *  - redraft : projection pour le reste de la saison ;
 *  - dynasty : projection sur une saison de 82 matchs, multipliée par une courbe d'âge.
 * Les votes ajustent ensuite chaque valeur : valeur finale = départ × exp(ajustement).
 */

//#region seed
const VL_SC = { G: 1, A: 1, S: 0, W: 2, V: 0, GA: 0, SO: 3, L: 0, OTL: 0, PPP: 0, SHP: 0, GWG: 0, PM: 0, PIM: 0, HIT: 0, BLK: 0, TK: 0, GV: 0 };
const VL_XS = ["PPP", "SHP", "GWG", "PM", "PIM", "HIT", "BLK", "TK", "GV"], VL_XG = ["SO", "L", "OTL"]; // statistiques supplémentaires (patineurs, gardiens)
const VL_CAPS = { A: 6, D: 4, G: 2 };
const VL_SKATER_AGE = { 20: 1.35, 21: 1.3, 22: 1.25, 23: 1.2, 24: 1.12, 25: 1.06, 26: 1.02, 27: 1, 28: 0.95, 29: 0.88, 30: 0.8, 31: 0.7, 32: 0.6, 33: 0.5 };
const VL_GOALIE_AGE = { 22: 1.2, 23: 1.18, 24: 1.15, 25: 1.12, 26: 1.1, 27: 1.05, 28: 1.05, 29: 1.05, 30: 1.05, 31: 1, 32: 0.9, 33: 0.8, 34: 0.7 };
function vlAgeFactor(age, pos) {
  if (!(age > 0)) return 1;
  const a = Math.round(age);
  if (pos === "G") return a <= 22 ? 1.2 : a >= 35 ? 0.55 : VL_GOALIE_AGE[a];
  return a <= 20 ? 1.35 : a >= 34 ? 0.4 : VL_SKATER_AGE[a];
}
function vlAgeOf(birth, now) {
  const t = Date.parse(birth);
  return Number.isFinite(t) ? ((now ?? Date.now()) - t) / 31557600000 : 0;
}
// rows : { id, p ("A"|"D"|"G"), ra, rb, rc (stats projetées pour le reste), rx (autres statistiques projetées : PPP, HIT, BLK, SO...), eg (matchs attendus), rg (matchs restants de l'équipe), ag (âge), fr (points projetés fixes, ancien format) }
function seedValues(rows, o = {}) {
  const mode = o.mode === "dynasty" ? "dynasty" : "redraft";
  const sc = { ...VL_SC, ...(o.sc || {}) }, caps = { ...VL_CAPS, ...(o.caps || {}) }, teams = o.teams > 0 ? o.teams : 12;
  const pv = (r) => {
    if (r.fr != null) return r.fr;
    let t = r.p === "G" ? (r.ra || 0) * sc.W + (r.rb || 0) * sc.V + (r.rc || 0) * sc.GA : (r.ra || 0) * sc.G + (r.rb || 0) * sc.A + (r.rc || 0) * sc.S;
    if (r.rx) for (const z of (r.p === "G" ? VL_XG : VL_XS)) t += (r.rx[z] || 0) * (sc[z] || 0);
    return t;
  };
  const x = rows.map((r) => {
    const rest = pv(r);
    if (mode === "redraft") return rest;
    if (!(r.eg > 0)) return rest;
    return (rest / r.eg) * 82 * (r.rg > 0 ? Math.min(1, r.eg / r.rg) : 1);
  });
  const repl = {};
  for (const pos of ["A", "D", "G"]) {
    const list = rows.map((r, i) => (r.p === pos ? x[i] : null)).filter((v) => v != null).sort((a, b) => b - a);
    repl[pos] = list.length ? list[Math.min(Math.max(Math.round((caps[pos] || 0) * teams), 1) - 1, list.length - 1)] : 0;
  }
  const raw = rows.map((r, i) => (Math.max(x[i] - repl[r.p], 0) + 1) * (mode === "dynasty" ? vlAgeFactor(r.ag, r.p) : 1));
  const max = Math.max(1e-9, ...raw);
  return new Map(rows.map((r, i) => [r.id, (raw[i] / max) * 100]));
}
// Combine les valeurs de départ avec les ajustements issus des votes (adj : { id: [ajustement, nbVotes] }).
function applyAdjust(seed, adj) {
  const out = new Map();
  for (const [id, v] of seed) { const a = adj && adj[id] ? adj[id][0] : 0; out.set(id, v * Math.exp(Math.max(-1.2, Math.min(1.2, a)))); }
  const max = Math.max(1e-9, ...out.values());
  for (const [id, v] of out) out.set(id, (v / max) * 100);
  return out;
}
//#endregion

/* Ajustement par votes : régression logistique avec a priori (Bradley-Terry régularisé).
 * P(A préféré à B) = sigmoïde( S*(ln vA - ln vB) + tA - tB ) ; t suit une loi normale(0, SIGMA²).
 * Retourne, par joueur, [ajustement en log-valeur = t / S, nombre de votes]. */
export const FIT = { S: 1.5, SIGMA: 1.0, ITER: 60 };
export function fitStrengths(votes, seed, { S = FIT.S, SIGMA = FIT.SIGMA, ITER = FIT.ITER } = {}) {
  const ids = [...new Set(votes.flatMap((v) => [v.a, v.b]))].filter((id) => seed.has(id));
  const idx = new Map(ids.map((id, i) => [id, i]));
  const V = votes.filter((v) => idx.has(v.a) && idx.has(v.b)).map((v) => ({ i: idx.get(v.a), j: idx.get(v.b), y: v.w === v.a ? 1 : 0, off: S * (Math.log(seed.get(v.a)) - Math.log(seed.get(v.b))) }));
  const t = new Float64Array(ids.length), n = new Int32Array(ids.length);
  V.forEach((v) => { n[v.i]++; n[v.j]++; });
  const lam = 1 / (SIGMA * SIGMA);
  for (let it = 0; it < ITER; it++) {
    const g = new Float64Array(ids.length), h = new Float64Array(ids.length).fill(lam);
    g.forEach((_, k) => (g[k] = -lam * t[k]));
    for (const v of V) {
      const p = 1 / (1 + Math.exp(-(v.off + t[v.i] - t[v.j]))), d = v.y - p, w = p * (1 - p);
      g[v.i] += d; g[v.j] -= d; h[v.i] += w; h[v.j] += w;
    }
    for (let k = 0; k < t.length; k++) t[k] += 0.8 * g[k] / h[k];
  }
  const out = {};
  ids.forEach((id, k) => { out[id] = [Math.round((t[k] / S) * 1000) / 1000, n[k]]; });
  return { adj: out, used: V.length };
}

export { seedValues, applyAdjust, vlAgeOf as ageOf, vlAgeFactor as ageFactor };
