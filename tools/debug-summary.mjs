// Prints what was measured on a page (from RP_DEBUG output), for tuning.
// Usage: node tools/debug-summary.mjs test-results/debug/<page>.json [maxY]
import fs from 'node:fs';
const d = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const maxY = Number(process.argv[3] || 1e9);
const txt = (h) => h.replace(/<img[^>]*>/g, '[IMG]').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').slice(0, 60);
console.log(`page ${d.width}x${d.height} items=${d.items.length} panels=${d.panels.length} rasters=${d.rasters.length}`);
const rows = [
  ...d.items.map((i) => ({ k: 'I', ...i, t: txt(i.html) })),
  ...d.panels.map((p) => ({ k: 'P', ...p, t: p.bg })),
].filter((r) => r.y < maxY).sort((a, b) => a.y - b.y || a.x - b.x);
for (const r of rows) console.log(`${r.k} ${String(r.x).padStart(5)} ${String(r.y).padStart(6)} ${String(r.w).padStart(5)}x${String(r.h).padEnd(5)} ${r.t}`);
