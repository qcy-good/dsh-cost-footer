// 一次性探针：解压会话日志，打印最近若干 assistant/message 的 source 与 usage。
const fs = require('node:fs');
const zlib = require('node:zlib');

const file = process.argv[2];
const tail = Number(process.argv[3] || 5);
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
  for (const line of text.split('\n')) {
    if (line.trim()) lines.push(line);
  }
}
const msgs = [];
for (const line of lines) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    continue;
  }
  const ev = obj.event || obj;
  const type = ev.type || obj.type;
  if (type !== 'assistant/message') continue;
  const data = ev.data || {};
  const src = (data.message && data.message.source) || {};
  msgs.push({
    turn: data.turn,
    step: data.step,
    model: src.model || null,
    provider: src.provider || null,
    kind: src.kind || null,
    srcKeys: Object.keys(src),
    usage: data.usage || null,
  });
}
const out = msgs.slice(-tail);
console.log(JSON.stringify({ frames: starts.length, lines: lines.length, total: msgs.length, tail: out }, null, 2));
