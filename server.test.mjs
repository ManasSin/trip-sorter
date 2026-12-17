// node server.test.mjs — runs the local API on a throwaway folder: listing, HEIC conversion,
// byte ranges for video, saving progress, path checks, and copying into _sorted/.
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { photoApi } from "./server.js";

const root = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "trip-sorter-test-"));
mkdirSync(path.join(root, "a")); mkdirSync(path.join(root, "b"));
const jpg = path.join(root, "a", "20261127_094734.jpg");
execFileSync("sips", ["-s", "format", "jpeg", "-z", "40", "60", "/System/Library/Desktop Pictures/.thumbnails/Big Sur Coastline.heic", "--out", jpg], { stdio: "ignore" });
execFileSync("sips", ["-s", "format", "heic", jpg, "--out", path.join(root, "b", "x.heic")], { stdio: "ignore" });
writeFileSync(path.join(root, "b", "20261127_094734.jpg"), readFileSync(jpg)); // same name, other folder
writeFileSync(path.join(root, "a", "clip.mp4"), Buffer.from("0123456789"));
writeFileSync(path.join(root, "notes.txt"), "not a photo");

let handler;
photoApi(root).configureServer({ middlewares: { use: (_, fn) => (handler = fn) } });
const server = http.createServer((req, res) => { req.url = req.url.replace(/^\/api/, ""); handler(req, res); });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}/api`;
const get = (p, init) => fetch(base + p, init);

try {
  const list = await (await get("/list")).json();
  assert.deepEqual(list.files.map((f) => f.p), ["a/20261127_094734.jpg", "a/clip.mp4", "b/20261127_094734.jpg", "b/x.heic"]);

  const heic = await get(`/media?p=${encodeURIComponent("b/x.heic")}`);
  assert.equal(heic.headers.get("content-type"), "image/jpeg");

  const raw = await get(`/media?raw&p=${encodeURIComponent("b/x.heic")}`);
  assert.equal(raw.headers.get("content-type"), "image/heic");
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), readFileSync(path.join(root, "b", "x.heic"))); // untouched original

  const thumb = await get(`/media?thumb&p=${encodeURIComponent("b/x.heic")}`);
  assert.equal(thumb.headers.get("content-type"), "image/jpeg");
  assert.ok(existsSync(path.join(root, ".sorter-cache", "thumbs")));
  assert.equal((await get(`/media?thumb&p=${encodeURIComponent("a/clip.mp4")}`)).headers.get("content-type"), "video/mp4"); // videos aren't thumbnailed here

  assert.equal((await get("/reveal", { method: "POST", body: JSON.stringify({ p: "../outside.jpg" }) })).status, 400);
  assert.ok(list.files.every((f) => Number.isInteger(f.t)));

  const part = await get(`/media?p=${encodeURIComponent("a/clip.mp4")}`, { headers: { Range: "bytes=2-4" } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), "234");

  assert.equal((await get(`/media?p=${encodeURIComponent("../../etc/hosts")}`)).status, 400);

  assert.equal((await get("/state", { method: "PUT", body: '{"names":{"a#0":"Friend"}}' })).status, 200);
  assert.equal((await get("/state", { method: "PUT", body: "{broken" })).status, 400);
  assert.deepEqual(await (await get("/state")).json(), { names: { "a#0": "Friend" } }); // broken save didn't replace it

  const groups = { "Friend A": ["a/20261127_094734.jpg", "b/20261127_094734.jpg", "b/x.heic"], "Places & nature": ["a/clip.mp4"] };
  assert.equal((await get("/export", { method: "POST", body: JSON.stringify({ groups: { x: ["../outside.jpg"] } }) })).status, 400);
  const waitDone = async () => { let j; do { await new Promise((r) => setTimeout(r, 50)); j = await (await get("/export")).json(); } while (j.running); return j; };
  await get("/export", { method: "POST", body: JSON.stringify({ groups }) });
  let job = await waitDone();
  assert.equal(job.copied, 4);
  assert.deepEqual(job.errors, []);
  assert.ok(existsSync(path.join(root, "_sorted", "Friend A", "20261127_094734.jpg")));
  assert.ok(existsSync(path.join(root, "_sorted", "Friend A", "b - 20261127_094734.jpg"))); // name clash kept apart
  assert.ok(existsSync(path.join(root, "_sorted", "Friend A", "x.heic"))); // the original HEIC, not the converted JPEG
  assert.ok(existsSync(path.join(root, "a", "20261127_094734.jpg"))); // originals untouched

  await get("/export", { method: "POST", body: JSON.stringify({ groups }) });
  job = await waitDone();
  assert.equal(job.skipped, 4); // running it again copies nothing twice

  assert.ok(!(await (await get("/list")).json()).files.some((f) => f.p.startsWith("_sorted"))); // copies are never re-listed
  console.log("server.test.mjs: all checks passed");
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true }); // only the throwaway folder made above
}
