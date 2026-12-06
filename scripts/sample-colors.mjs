import { PNG } from "pngjs"; import { readFileSync } from "node:fs";
const png = PNG.sync.read(readFileSync(process.argv[2]));
const pts = JSON.parse(process.argv[3]);
for (const [name,x,y] of pts){ const i=(png.width*y+x)<<2; const d=png.data; console.log(name.padEnd(14), x,y, '#'+[d[i],d[i+1],d[i+2]].map(v=>v.toString(16).padStart(2,'0')).join('')); }
