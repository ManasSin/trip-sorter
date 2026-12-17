// Local API for the trip sorter, mounted on the Vite dev server at /api.
// It reads photos from PHOTOS_DIR, converts HEIC for the browser, saves progress,
// and copies (never moves) originals into PHOTOS_DIR/_sorted/<group>/.
import { readdir, stat, mkdir, writeFile, readFile, rename } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import path from "node:path";

const run = promisify(execFile);
const IMAGE = /\.(jpe?g|png|webp|heic|heif)$/i;
const VIDEO = /\.(mp4|mov|m4v)$/i;
const HEIC = /\.(heic|heif)$/i;
const TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", mp4: "video/mp4", mov: "video/quicktime", m4v: "video/mp4", heic: "image/heic", heif: "image/heif" };
export const OUT_DIR = "_sorted";
const CACHE_DIR = ".sorter-cache";

export function safeName(name) {
  return String(name).replace(/[/\\:\0]/g, "-").replace(/^[.\s]+/, "").trim().slice(0, 80) || "Unnamed";
}

export function photoApi(rootDir) {
  const root = path.resolve(rootDir);
  const cache = path.join(root, CACHE_DIR);
  const stateFile = path.join(cache, "state.json");

  // Every path from the browser goes through here: nothing outside the photo folder is served or copied.
  const inside = (rel) => {
    const p = path.resolve(root, String(rel ?? ""));
    if (!p.startsWith(root + path.sep)) throw Object.assign(new Error("path outside the photo folder"), { status: 400 });
    return p;
  };

  async function list() {
    const files = [];
    const walk = async (dir) => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".") || e.name === OUT_DIR) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else if (IMAGE.test(e.name) || VIDEO.test(e.name)) {
          const st = await stat(full);
          files.push({ p: path.relative(root, full), size: st.size, video: VIDEO.test(e.name), t: Math.round(st.mtimeMs / 1000) });
        }
      }
    };
    await walk(root);
    files.sort((a, b) => a.p.localeCompare(b.p, undefined, { numeric: true }));
    return { root, files };
  }

  // Photo -> JPEG of at most `side` px with macOS's built-in sips, cached on the same drive:
  // HEIC for the browser (2048) and small gallery thumbnails. A few at a time so the grid doesn't swamp it.
  const converting = new Map();
  let slots = 4;
  const waiters = [];
  async function jpeg(src, side = 2048) {
    const hash = createHash("sha1").update(src).digest("hex");
    const out = side === 2048 ? path.join(cache, "heic", `${hash}.jpg`) : path.join(cache, "thumbs", `${hash}-${side}.jpg`);
    try { await stat(out); return out; } catch {}
    if (!converting.has(out)) {
      converting.set(out, (async () => {
        while (slots === 0) await new Promise((r) => waiters.push(r));
        slots--;
        try {
          await mkdir(path.dirname(out), { recursive: true });
          const tmp = `${out}.${process.pid}.tmp.jpg`;
          await run("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "85", "-Z", String(side), src, "--out", tmp]);
          await rename(tmp, out);
          return out;
        } finally {
          slots++;
          waiters.shift()?.();
          converting.delete(out);
        }
      })());
    }
    return converting.get(out);
  }

  async function sendFile(req, res, file) {
    const { size } = await stat(file);
    let start = 0, end = size - 1;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (m) {
      if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], size - 1); }
      else if (m[2]) start = Math.max(0, size - +m[2]);
      if (start > end) { res.writeHead(416, { "Content-Range": `bytes */${size}` }); return res.end(); }
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Length", end - start + 1);
    res.setHeader("Content-Type", TYPES[path.extname(file).slice(1).toLowerCase()] ?? "application/octet-stream");
    res.setHeader("Cache-Control", "private, max-age=86400");
    createReadStream(file, { start, end }).pipe(res);
  }

  async function body(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8");
  }

  // Node's COPYFILE_FICLONE never clones on macOS (it silently makes a full copy), so use
  // cp -c: clonefile(2) on APFS, sharing storage with the original; a normal copy elsewhere.
  async function cloneFile(src, dst) {
    const exists = await stat(dst).then(() => true, (e) => { if (e.code === "ENOENT") return false; throw e; });
    if (exists) throw Object.assign(new Error("exists"), { code: "EEXIST" });
    await run("/bin/cp", ["-c", "-n", src, dst]);
  }

  // Copying runs in the background; the page polls its progress.
  let job = { running: false, done: 0, total: 0, copied: 0, skipped: 0, errors: [], out: path.join(root, OUT_DIR) };

  async function exportGroups(groups) {
    const tasks = [];
    for (const [group, rels] of Object.entries(groups)) {
      const dir = path.join(root, OUT_DIR, safeName(group));
      const used = new Map(); // file name -> source, so two sources never land on one name
      for (const rel of [...new Set(rels)].sort()) {
        const src = inside(rel);
        let name = path.basename(src);
        if (used.has(name) && used.get(name) !== src) name = `${safeName(path.dirname(rel))} - ${name}`;
        used.set(name, src);
        tasks.push({ src, dst: path.join(dir, name) });
      }
    }
    job = { running: true, done: 0, total: tasks.length, copied: 0, skipped: 0, errors: [], out: path.join(root, OUT_DIR) };
    for (const t of tasks) {
      try {
        await mkdir(path.dirname(t.dst), { recursive: true });
        await cloneFile(t.src, t.dst);
        job.copied++;
      } catch (err) {
        if (err.code === "EEXIST" && (await stat(t.dst)).size === (await stat(t.src)).size) job.skipped++; // copied by an earlier run
        else job.errors.push(`${path.relative(root, t.dst)}: ${err.code ?? err.message}`);
      }
      job.done++;
    }
    job.running = false;
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://local");
    const json = (data) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(data)); };

    if (req.method === "GET" && url.pathname === "/list") return json(await list());

    if (req.method === "GET" && url.pathname === "/media") {
      const src = inside(url.searchParams.get("p"));
      if (url.searchParams.has("raw")) return sendFile(req, res, src); // the original bytes, for dragging out at full size
      if (url.searchParams.has("thumb") && IMAGE.test(src)) return sendFile(req, res, await jpeg(src, 480));
      return sendFile(req, res, HEIC.test(src) ? await jpeg(src) : src);
    }

    if (req.method === "POST" && url.pathname === "/reveal") {
      await run("open", ["-R", inside(JSON.parse(await body(req)).p)]); // selects the file in a Finder window
      return json({ ok: true });
    }

    if (url.pathname === "/state") {
      if (req.method === "GET") {
        res.setHeader("Content-Type", "application/json");
        return res.end(await readFile(stateFile, "utf8").catch(() => "{}"));
      }
      if (req.method === "PUT") {
        const text = await body(req);
        JSON.parse(text); // never replace saved progress with a broken file
        await mkdir(cache, { recursive: true });
        await writeFile(`${stateFile}.tmp`, text);
        await rename(`${stateFile}.tmp`, stateFile);
        return json({ ok: true });
      }
    }

    if (url.pathname === "/export") {
      if (req.method === "GET") return json(job);
      if (req.method === "POST") {
        if (job.running) return json({ error: "A copy is already running." });
        const { groups } = JSON.parse(await body(req));
        for (const rels of Object.values(groups)) rels.forEach(inside); // reject bad paths before copying anything
        exportGroups(groups).catch((err) => { job.running = false; job.errors.push(err.message); });
        return json({ started: true });
      }
    }

    res.statusCode = 404;
    res.end("not found");
  }

  return {
    name: "photo-api",
    configureServer(server) {
      server.middlewares.use("/api", (req, res) => {
        handle(req, res).catch((err) => {
          if (err instanceof SyntaxError) err.status = 400; // a request body that isn't JSON
          if (!err.status) console.error(err); // rejected requests are expected; only log real failures
          if (!res.headersSent) res.statusCode = err.status ?? 500;
          res.end(err.message);
        });
      });
    },
  };
}
