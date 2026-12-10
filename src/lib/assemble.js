// Combine ASR words (absolute seconds) with speaker turns into speaker-attributed blocks + exports.
export function assignWords(words, turns) {
  // words: [{start,end,word}], turns: [{start,end,speaker}] (may overlap)
  return words.map((w) => {
    let best = null, bo = 0;
    const mid = (w.start + w.end) / 2;
    for (const t of turns) {
      const o = Math.min(w.end, t.end) - Math.max(w.start, t.start);
      if (o > bo) { bo = o; best = t.speaker; }
    }
    if (!best) { // nearest turn
      let bd = Infinity;
      for (const t of turns) { const d = mid < t.start ? t.start - mid : mid > t.end ? mid - t.end : 0; if (d < bd) { bd = d; best = t.speaker; } }
    }
    return { ...w, speaker: best ?? 'Unknown' };
  });
}
export function wordsToBlocks(words, maxGap = 2.0) {
  const blocks = [];
  for (const w of words) {
    const last = blocks[blocks.length - 1];
    if (last && last.speaker === w.speaker && w.start - last.end <= maxGap) { last.text += ' ' + w.word.trim(); last.end = w.end; }
    else blocks.push({ speaker: w.speaker, start: w.start, end: w.end, text: w.word.trim() });
  }
  return blocks;
}
export function fmtClock(sec, baseEpochMs = null) {
  if (baseEpochMs != null) { const d = new Date(baseEpochMs + sec * 1000); return d.toTimeString().slice(0, 8); }
  const s = Math.max(0, Math.floor(sec)); return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, '0')).join(':');
}
export function exportTxt(blocks, names = {}, base = null) { return blocks.map((b) => `[${fmtClock(b.start, base)}] ${names[b.speaker] || b.speaker}: ${b.text}`).join('\n'); }
export function exportMd(blocks, names = {}, base = null, title = 'Meeting transcript') {
  return `# ${title}\n\n` + blocks.map((b) => `**${names[b.speaker] || b.speaker}** \`${fmtClock(b.start, base)}\`  \n${b.text}\n`).join('\n');
}
export function exportJson(blocks, names = {}, meta = {}) { return JSON.stringify({ ...meta, speakers: names, blocks }, null, 2); }
