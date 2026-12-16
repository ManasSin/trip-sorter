// Serve LiteRT.js's and ONNX Runtime's Wasm runtimes from this app instead of an unpinned CDN,
// so the app matches the installed packages and works offline once the models are cached.
import { cpSync, mkdirSync, readdirSync } from "node:fs";

mkdirSync("public/litert", { recursive: true });
cpSync("node_modules/@litertjs/core/wasm", "public/litert", { recursive: true });

mkdirSync("public/ort", { recursive: true });
for (const f of readdirSync("node_modules/onnxruntime-web/dist")) {
  if (/^ort-wasm-simd-threaded(\.jsep)?\.(wasm|mjs)$/.test(f)) cpSync(`node_modules/onnxruntime-web/dist/${f}`, `public/ort/${f}`);
}
