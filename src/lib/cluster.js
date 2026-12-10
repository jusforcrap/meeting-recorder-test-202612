// Speaker clustering over embeddings + enrollment matching.
export function l2norm(v) { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; return Float32Array.from(v, (x) => x / s); }
export function cosine(a, b) { let s = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return s / (Math.sqrt(na * nb) || 1); }

/**
 * Average-linkage agglomerative clustering (cosine similarity), weighted by duration.
 * items: [{emb: Float32Array, weight: number}] ; threshold: merge while best avg similarity >= threshold.
 * Returns array of cluster ids (0..k-1), ordered by first appearance.
 */
export function agglomerative(items, threshold = 0.5, maxClusters = 0) {
  const n = items.length;
  if (!n) return [];
  const E = items.map((it) => l2norm(it.emb));
  let clusters = items.map((_, i) => [i]);
  const sim = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? -Infinity : cosine(E[i], E[j]))));
  // cluster-level average similarity matrix
  let C = sim.map((r) => r.slice());
  while (clusters.length > 1) {
    let bi = -1, bj = -1, best = -Infinity;
    for (let i = 0; i < clusters.length; i++) for (let j = i + 1; j < clusters.length; j++) if (C[i][j] > best) { best = C[i][j]; bi = i; bj = j; }
    if (best < threshold && !(maxClusters > 0 && clusters.length > maxClusters)) break;
    const a = clusters[bi], b = clusters[bj], wa = a.length, wb = b.length;
    const merged = a.concat(b);
    // Lance-Williams update for average linkage
    const newRow = C[bi].map((v, k) => (wa * v + wb * C[bj][k]) / (wa + wb));
    clusters[bi] = merged; C[bi] = newRow; for (let k = 0; k < C.length; k++) C[k][bi] = newRow[k];
    C[bi][bi] = -Infinity;
    clusters.splice(bj, 1); C.splice(bj, 1); for (const row of C) row.splice(bj, 1);
  }
  const labels = new Array(n);
  clusters.sort((x, y) => Math.min(...x) - Math.min(...y)).forEach((cl, ci) => cl.forEach((i) => (labels[i] = ci)));
  return labels;
}

export function centroids(items, labels) {
  const k = Math.max(-1, ...labels) + 1, dim = items[0]?.emb.length || 0;
  const cs = Array.from({ length: k }, () => new Float32Array(dim)), w = new Array(k).fill(0);
  items.forEach((it, i) => { const e = l2norm(it.emb), l = labels[i], wt = it.weight || 1; w[l] += wt; for (let d = 0; d < dim; d++) cs[l][d] += e[d] * wt; });
  return cs.map((c) => l2norm(c));
}

/** Map cluster centroids to enrolled people (one-to-one, greedy by similarity). Returns {clusterIdx: {name, sim}}. */
export function matchEnrolled(cents, enrolled, minSim = 0.45) {
  const pairs = [];
  cents.forEach((c, ci) => enrolled.forEach((p, pi) => pairs.push([cosine(c, p.emb), ci, pi])));
  pairs.sort((a, b) => b[0] - a[0]);
  const used = new Set(), done = new Set(), out = {};
  for (const [s, ci, pi] of pairs) { if (s < minSim) break; if (done.has(ci) || used.has(pi)) continue; out[ci] = { name: enrolled[pi].name, sim: s }; done.add(ci); used.add(pi); }
  return out;
}

/**
 * Fold clusters whose total speech is below minSec into the most similar large cluster.
 * Short/edge fragments give unreliable embeddings and otherwise become phantom speakers.
 */
export function mergeSmallClusters(items, labels, minSec = 8) {
  const k = Math.max(-1, ...labels) + 1;
  const dur = new Array(k).fill(0);
  items.forEach((it, i) => (dur[labels[i]] += it.weight || 0));
  const big = [...dur.keys()].filter((c) => dur[c] >= minSec);
  if (!big.length || big.length === k) return renumber(labels);
  const cents = centroids(items, labels);
  const map = {};
  for (let c = 0; c < k; c++) {
    if (dur[c] >= minSec) { map[c] = c; continue; }
    let best = big[0], bs = -Infinity;
    for (const b of big) { const s = cosine(cents[c], cents[b]); if (s > bs) { bs = s; best = b; } }
    map[c] = best;
  }
  return renumber(labels.map((l) => map[l]));
}
function renumber(labels) { const m = new Map(); return labels.map((l) => { if (!m.has(l)) m.set(l, m.size); return m.get(l); }); }

/**
 * Clustering that scales to a 6-hour meeting (thousands of embeddings): a leader pass builds
 * micro-clusters, then average-linkage runs on their centroids. Small inputs go straight to agglomerative.
 */
export function clusterLarge(items, threshold = 0.5, maxClusters = 0, cap = 300) {
  if (items.length <= cap) return agglomerative(items, threshold, maxClusters);
  let micro = 0.8, res;
  do {
    const cents = [], w = [], assign = [];
    for (const it of items) {
      const e = l2norm(it.emb); let best = -1, bs = -Infinity;
      for (let j = 0; j < cents.length; j++) { const s = cosine(e, cents[j]); if (s > bs) { bs = s; best = j; } }
      if (bs >= micro) {
        const c = cents[best], wt = it.weight || 1, tot = w[best] + wt;
        for (let d = 0; d < c.length; d++) c[d] = (c[d] * w[best] + e[d] * wt) / tot;
        cents[best] = l2norm(c); w[best] = tot; assign.push(best);
      } else { cents.push(Float32Array.from(e)); w.push(it.weight || 1); assign.push(cents.length - 1); }
    }
    res = { cents, w, assign }; micro -= 0.05;
  } while (res.cents.length > cap && micro > 0.3);
  const ml = agglomerative(res.cents.map((c, j) => ({ emb: c, weight: res.w[j] })), threshold, maxClusters);
  return res.assign.map((a) => ml[a]);
}
