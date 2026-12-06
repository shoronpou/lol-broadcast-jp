// 試験用の偽の VOICEVOX 互換エンジン（本物の声ではない）。決まった長さの正弦波の WAV を返す。
// 使い方: node scripts/fake-voicevox.mjs <port>   （LOLB_TTS=voicevox LOLB_TTS_URL=http://127.0.0.1:<port> で番組サーバーが使う）
import http from "node:http";
const port = Number(process.argv[2] ?? 47835);
function wav(sec = 1.6, rate = 22050) {
  const n = Math.round(sec * rate), data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 9000), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
http.createServer((req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  req.resume();
  if (p === "/speakers") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([{ name: "偽の女声", styles: [{ id: 1, name: "ノーマル" }] }, { name: "偽の男声", styles: [{ id: 2, name: "ノーマル" }] }]));
  if (p === "/audio_query") return res.writeHead(200, { "content-type": "application/json" }).end("{}");
  if (p === "/synthesis") return res.writeHead(200, { "content-type": "audio/wav" }).end(wav());
  res.writeHead(404).end();
}).listen(port, "127.0.0.1", () => console.log(`fake-voicevox http://127.0.0.1:${port}`));
