// Accuracy metrics: WER / CER (with Hinglish-friendly normalisation) and frame-level DER.
export function normalizeText(s) {
  return (s || '').normalize('NFC').toLowerCase()
    .replace(/[।॥]/g, ' ')            // Devanagari danda
    .replace(/[\p{P}\p{S}]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}
function editDistance(a, b) {
  const m = a.length, n = b.length;
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}
export function wer(ref, hyp) {
  const r = normalizeText(ref).split(' ').filter(Boolean), h = normalizeText(hyp).split(' ').filter(Boolean);
  if (!r.length) return h.length ? 1 : 0;
  return editDistance(r, h) / r.length;
}
export function cer(ref, hyp) {
  const r = [...normalizeText(ref).replace(/ /g, '')], h = [...normalizeText(hyp).replace(/ /g, '')];
  if (!r.length) return h.length ? 1 : 0;
  return editDistance(r, h) / r.length;
}

/** Parse reference turns: lines "start end speaker" (seconds) or "mm:ss mm:ss speaker" or RTTM. */
export function parseTurns(text) {
  const t = (x) => x.includes(':') ? x.split(':').reduce((a, p) => a * 60 + parseFloat(p), 0) : parseFloat(x);
  const out = [];
  for (const line of (text || '').split(/\r?\n/)) {
    const p = line.trim().split(/[\s,]+/);
    if (p.length < 3 || p[0].startsWith('#')) continue;
    if (p[0] === 'SPEAKER' && p.length >= 8) { const s = parseFloat(p[3]); out.push({ start: s, end: s + parseFloat(p[4]), speaker: p[7] }); continue; }
    const s = t(p[0]), e = t(p[1]);
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) out.push({ start: s, end: e, speaker: p.slice(2).join(' ') });
  }
  return out;
}
function toFrames(turns, step, nFrames) {
  const frames = Array.from({ length: nFrames }, () => new Set());
  for (const tr of turns) for (let i = Math.max(0, Math.floor(tr.start / step)); i < Math.min(nFrames, Math.ceil(tr.end / step)); i++) frames[i].add(tr.speaker);
  return frames;
}
function permutations(arr, k) {
  if (k === 0) return [[]];
  const out = [];
  arr.forEach((x, i) => { for (const p of permutations(arr.filter((_, j) => j !== i), k - 1)) out.push([x, ...p]); });
  return out;
}
/** Frame-level DER (no collar). Returns {der, miss, falseAlarm, confusion, mapping}. */
export function der(refTurns, hypTurns, step = 0.01) {
  const end = Math.max(0, ...refTurns.map((t) => t.end), ...hypTurns.map((t) => t.end));
  const n = Math.ceil(end / step);
  const R = toFrames(refTurns, step, n), H = toFrames(hypTurns, step, n);
  const refSpk = [...new Set(refTurns.map((t) => t.speaker))], hypSpk = [...new Set(hypTurns.map((t) => t.speaker))];
  // co-occurrence matrix
  const co = hypSpk.map(() => refSpk.map(() => 0));
  for (let i = 0; i < n; i++) for (const h of H[i]) for (const r of R[i]) co[hypSpk.indexOf(h)][refSpk.indexOf(r)]++;
  // best one-to-one mapping hyp->ref
  let mapping = {};
  if (hypSpk.length <= 7 && refSpk.length <= 8) {
    let best = -1;
    const k = Math.min(hypSpk.length, refSpk.length);
    const refIdx = refSpk.map((_, i) => i), hypIdx = hypSpk.map((_, i) => i);
    for (const hp of permutations(hypIdx, k)) for (const rp of (k <= 5 ? permutations(refIdx, k) : [refIdx.slice(0, k)])) {
      let s = 0; for (let j = 0; j < k; j++) s += co[hp[j]][rp[j]];
      if (s > best) { best = s; mapping = {}; for (let j = 0; j < k; j++) mapping[hypSpk[hp[j]]] = refSpk[rp[j]]; }
    }
  } else {
    const pairs = []; co.forEach((row, h) => row.forEach((v, r) => pairs.push([v, h, r]))); pairs.sort((a, b) => b[0] - a[0]);
    const uh = new Set(), ur = new Set();
    for (const [, h, r] of pairs) if (!uh.has(h) && !ur.has(r)) { mapping[hypSpk[h]] = refSpk[r]; uh.add(h); ur.add(r); }
  }
  let total = 0, miss = 0, fa = 0, conf = 0;
  for (let i = 0; i < n; i++) {
    const nr = R[i].size, nh = H[i].size;
    total += nr;
    let correct = 0; for (const h of H[i]) if (mapping[h] && R[i].has(mapping[h])) correct++;
    miss += Math.max(0, nr - nh); fa += Math.max(0, nh - nr); conf += Math.min(nr, nh) - correct;
  }
  const d = total ? (miss + fa + conf) / total : 0;
  return { der: d, miss: total ? miss / total : 0, falseAlarm: total ? fa / total : 0, confusion: total ? conf / total : 0, mapping, refSpeakers: refSpk.length, hypSpeakers: hypSpk.length };
}
