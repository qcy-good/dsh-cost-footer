// 一次性探针：按轮次统计 assistant/message 的 step 范围与首条 step，确认 step 0 是否存在。
const fs = require('node:fs');
const zlib = require('node:zlib');

const file = process.argv[2];
const buf = fs.readFileSync(file);
const starts = [];
for (let i = 0; i + 3 < buf.length; i += 1) {
  if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) starts.push(i);
}
const lines = [];
for (let k = 0; k < starts.length; k += 1) {
  const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
  let text = '';
  try {
    text = zlib.zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8');
  } catch {
    continue;
  }
  for (const line of text.split('\n')) if (line.trim()) lines.push(line);
}

const turns = new Map();
let lastTurn = null;
for (const line of lines) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    continue;
  }
  const ev = obj.event || obj;
  const type = ev.type || obj.type;
  const data = ev.data || {};
  if (type === 'assistant/message') {
    const turn = data.turn;
    const step = data.step;
    if (!Number.isFinite(turn) || !Number.isFinite(step)) continue;
    let row = turns.get(turn);
    if (!row) {
      row = { turn, first: step, min: step, max: step, count: 0, providers: new Set() };
      turns.set(turn, row);
    }
    row.count += 1;
    row.min = Math.min(row.min, step);
    row.max = Math.max(row.max, step);
    const src = (data.message && data.message.source) || {};
    if (src.provider) row.providers.add(src.provider);
    lastTurn = turn;
  }
}
const rows = [...turns.values()].sort((a, b) => a.turn - b.turn).slice(-6);
console.log(
  JSON.stringify(
    {
      lastTurn,
      rows: rows.map((r) => ({
        turn: r.turn,
        firstStep: r.first,
        minStep: r.min,
        maxStep: r.max,
        count: r.count,
        providers: [...r.providers],
      })),
    },
    null,
    2,
  ),
);
