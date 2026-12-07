// 一次性探针：统计会话日志里出现过的事件类型（确认是否有 turn/start 可用于取基线）。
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

const counts = new Map();
let sampleTurnStart = null;
for (const line of lines) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    continue;
  }
  const ev = obj.event || obj;
  const type = ev.type || obj.type;
  if (!type) continue;
  counts.set(type, (counts.get(type) || 0) + 1);
  if (type === 'turn/start' && !sampleTurnStart) sampleTurnStart = ev.data || null;
}
const rows = [...counts.entries()].sort((a, b) => b[1] - a[1]);
console.log(JSON.stringify({ rows, sampleTurnStart }, null, 2));
