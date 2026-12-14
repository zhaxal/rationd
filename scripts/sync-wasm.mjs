import fs from "node:fs";
import path from "node:path";

const src = path.resolve(process.cwd(), "node_modules/zxing-wasm/dist/reader/zxing_reader.wasm");
const destDir = path.resolve(process.cwd(), "public/wasm");
const dest = path.join(destDir, "zxing_reader.wasm");

if (!fs.existsSync(src)) {
  console.error(`Missing source WASM file at ${src}`);
  process.exit(1);
}

fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(src, dest);
console.log(`Synced zxing_reader.wasm (${fs.statSync(dest).size} bytes) -> public/wasm/zxing_reader.wasm`);
