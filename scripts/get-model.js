// Downloads OpenCV's SFace face-recognition model (Apache-2.0, ~37 MB) into public/models/
// and checks its SHA-256, so every setup runs the exact model this app was tested with.
// Skips the download when a verified copy is already there.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const URL = "https://huggingface.co/opencv/face_recognition_sface/resolve/main/face_recognition_sface_2021dec.onnx";
const SHA256 = "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79";
const OUT = "public/models/sface.onnx";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

if (existsSync(OUT) && sha(readFileSync(OUT)) === SHA256) {
  console.log(`${OUT} already present and verified.`);
  process.exit(0);
}

console.log(`Downloading SFace model to ${OUT} …`);
const res = await fetch(URL);
if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} from ${URL}`);
const buf = Buffer.from(await res.arrayBuffer());
if (sha(buf) !== SHA256) throw new Error(`Checksum mismatch for ${URL}: got ${sha(buf)}, expected ${SHA256}`);
mkdirSync("public/models", { recursive: true });
writeFileSync(`${OUT}.tmp`, buf);
renameSync(`${OUT}.tmp`, OUT);
console.log(`Saved and verified ${OUT} (${(buf.length / 1e6).toFixed(1)} MB).`);
