import { Eye, Analysis } from "@desert-ant-labs/eye";
import { loadFaceModel, embedFaces, clusterFaces, toB64, fromB64 } from "./faces.js";

const $ = (id) => document.getElementById(id);

// Large photos are scaled down before analysis: Eye works on small inputs anyway,
// and moving fewer pixels into the model keeps throughput up.
const MAX_SIDE = 1024;
const LANES = Number(new URLSearchParams(location.search).get("lanes")) || 6;
const VIDEO_POINTS = [0.15, 0.5, 0.85]; // where in each video a frame is taken
// "layout" (crops, framing) isn't used here; skipping it makes each photo about 25% faster.
const PARTS = { parts: ["photo", "faces", "sharpness"] };
const STATE_VERSION = 2; // bump when the saved analysis changes meaning

const items = []; // { index, path, size, video, url, thumb, analysis, faces, ms, error, tile, lane, t0, t1, t2 }
let root = "";
let eye = null;
let eyeReady = null;
let queue = [];
let running = false;
let startedAt = 0;
let finishedAt = 0;
let doneCount = 0;
let runStartDone = 0; // doneCount when the current timed run began
let duplicateGroups = [];
let duplicateExtras = new Set();
let bestShots = new Set();
let view = "all";
const lastCounts = {};
const perf = { backend: "", gpu: "", loadMs: 0, singleMs: 0, rateSamples: [], peak: 0, bytes: 0 };

// Friends: faces grouped into people; names are stored per face so they survive regrouping.
let names = {}; // "<path>#<face index>" -> friend name
let people = []; // [{ id, faces, items: Set<item index>, name, cover }]
let friendsByItem = new Map(); // item index -> Set of friend names
let selected = null; // { type: "group", id } or { type: "friend", name }
let friendsVersion = 0; // bumped when groups, names or the selection change; the Friends view only rebuilds then

// ---------- categories ----------

// Group shots often have one face sitting right at the 0.5 cutoff; 0.75 keeps the clear cases.
const eyesClosed = (a) => (a.confidence("eyes_closed") ?? 0) >= 0.75;

const isPhoto = (a) => a.kind === "photo" || a.kind === "selfie" || a.kind === null;
const isStill = (it) => !it.video && isPhoto(it.analysis);
const isDoc = (a) => ["receipt", "screenshot", "document", "whiteboard", "id_card"].some((t) => a.kind === t || a.has(t));

const NATURE = "Places & nature";
const OTHERS = "Other people";
const DOCS = "Screenshots & documents";
const UNSORTED = "Could not read";

/** The folders an item is copied into. A photo with three friends goes into all three. */
function groupsOf(it) {
  if (!it.analysis) return [UNSORTED];
  const friends = friendsByItem.get(it.index);
  if (friends?.size) return [...friends];
  if (!it.video && isDoc(it.analysis)) return [DOCS];
  return it.faces.length ? [OTHERS] : [NATURE];
}

const CATEGORIES = [
  { id: "all", label: "All", test: () => true },
  { id: "friends", label: "Friends", test: (a, it) => (friendsByItem.get(it.index)?.size ?? 0) > 0 },
  { id: "nature", label: NATURE, test: (a, it) => groupsOf(it)[0] === NATURE },
  { id: "others", label: OTHERS, test: (a, it) => groupsOf(it)[0] === OTHERS },
  { id: "docs", label: DOCS, test: (a, it) => groupsOf(it)[0] === DOCS },
  { id: "videos", label: "Videos", test: (a, it) => it.video },
  { id: "blurry", label: "Blurry", test: (a, it) => isStill(it) && a.has("blurry") },
  { id: "dupes", label: "Duplicates", test: (a, it) => duplicateGroups.some((g) => g.includes(it.index)) },
  { id: "best", label: "Best shots", test: (a, it) => bestShots.has(it.index) },
];

// ---------- model ----------

async function pickBackend() {
  const asked = new URLSearchParams(location.search).get("backend");
  if (asked === "wasm" || asked === "webgpu") return asked;
  try {
    const adapter = await navigator.gpu?.requestAdapter();
    if (adapter) {
      const info = adapter.info ?? {};
      perf.gpu = [info.vendor, info.architecture].filter(Boolean).join(" · ");
      return "webgpu";
    }
  } catch {}
  return "wasm";
}

function warmupImage(w = 384, h = 384) {
  // A plain gradient: enough to compile every kernel so the first real photo isn't slow.
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext("2d");
  const grad = g.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, "#88a"); grad.addColorStop(1, "#334");
  g.fillStyle = grad; g.fillRect(0, 0, w, h);
  return g.getImageData(0, 0, w, h);
}

async function loadEye(accelerator) {
  const loaded = await Eye.load({
    accelerator,
    litertWasmDir: new URL("litert/", location.href).href,
    onProgress: (f) => {
      $("load-bar").style.width = `${Math.round(f * 100)}%`;
      $("load-text").textContent = `Downloading model… ${Math.round(f * 100)}%`;
      $("model").textContent = `model ${Math.round(f * 100)}%`;
    },
  });
  $("load-text").textContent = "Warming up…";
  const img = warmupImage();
  await loaded.analyze(img);
  await loaded.analyze(img);
  // One photo alone, at the size real photos are analyzed at: the honest single-photo latency.
  const probe = warmupImage(MAX_SIDE, Math.round(MAX_SIDE * 0.75));
  const t = performance.now();
  await loaded.analyze(probe);
  perf.singleMs = performance.now() - t;
  return loaded;
}

async function initModel() {
  $("load").hidden = false;
  const t0 = performance.now();
  const facesReady = loadFaceModel();
  let backend = await pickBackend();
  try {
    eye = await loadEye(backend);
  } catch (err) {
    if (backend !== "webgpu") throw err;
    console.warn("WebGPU failed, falling back to WebAssembly", err);
    backend = "wasm";
    eye = await loadEye(backend);
  }
  await facesReady;
  if (import.meta.env.DEV) Object.assign(window, { eye, app: { items, people: () => people } });
  const pill = $("backend");
  pill.textContent = backend === "webgpu" ? "WebGPU" : "WebAssembly (CPU)";
  pill.className = `pill ${backend === "webgpu" ? "gpu" : "cpu"}`;
  perf.backend = backend;
  perf.loadMs = performance.now() - t0;
  $("model").textContent = `model ready in ${(perf.loadMs / 1000).toFixed(1)}s`;
  $("load").hidden = true;
  renderMeta();
}

// ---------- files ----------

const mediaUrl = (p) => `/api/media?p=${encodeURIComponent(p)}`;

async function getJson(url, init) {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error(`${url}: ${r.status} ${await r.text()}`);
  return r.json();
}

// Capture time from names like 20261127_094734.heic or PXL_20261127_094734123.jpg, in seconds.
function dateOf(p) {
  const m = /(20\d\d)(\d\d)(\d\d)_(\d\d)(\d\d)(\d\d)/.exec(p.split("/").pop());
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000 : null;
}

async function start() {
  let list, saved;
  try {
    [list, saved] = await Promise.all([getJson("/api/list"), getJson("/api/state")]);
  } catch (err) {
    console.error(err);
    $("drop-title").textContent = "No photo folder";
    $("drop-text").textContent = 'Start the app with: PHOTOS_DIR="/path/to/photos" npm run dev';
    return;
  }
  root = list.root;
  // Results saved by an older version of the app are analysed again.
  if (saved.v !== STATE_VERSION) saved = { names: saved.names };
  names = saved.names ?? {};
  $("folder").textContent = root;
  const videos = list.files.filter((f) => f.video).length;
  $("drop-text").textContent = `${list.files.length - videos} photos and ${videos} videos in ${root}`;

  for (const f of list.files) {
    // Name times are local clock times stored as UTC; shift modified times the same way so both sort and print alike.
    const t = dateOf(f.p) ?? (f.t != null ? f.t - new Date(f.t * 1000).getTimezoneOffset() * 60 : 0);
    const item = { index: items.length, path: f.p, size: f.size, video: f.video, t, url: mediaUrl(f.p), thumb: null, analysis: null, faces: [], ms: 0, error: null };
    const s = saved.items?.[f.p];
    if (s) {
      try {
        item.analysis = Analysis.fromJSON(s.a);
        item.faces = s.faces.map((x) => ({ box: x.box, q: x.q, t: x.t, e: fromB64(x.e) }));
        item.thumb = s.thumb ?? null;
      } catch (err) {
        console.warn("saved result unreadable, analysing again", f.p, err);
        item.analysis = null;
      }
    }
    item.tile = makeTile(item);
    items.push(item);
    if (!item.analysis) queue.push(item);
  }
  doneCount = items.length - queue.length;
  items.forEach(updateTile);

  $("drop").hidden = true;
  $("run").hidden = false;
  recompute();
  render();
  if (queue.length) run();
  else { finishedAt = startedAt = performance.now(); $("export").disabled = false; }
}

async function decode(blob) {
  const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
  const scale = MAX_SIDE / Math.max(bitmap.width, bitmap.height);
  if (scale >= 1) return bitmap;
  const small = await createImageBitmap(bitmap, {
    resizeWidth: Math.round(bitmap.width * scale),
    resizeHeight: Math.round(bitmap.height * scale),
    resizeQuality: "high",
  });
  bitmap.close();
  return small;
}

/** A few still frames from a video, scaled like photos. */
function videoFrames(url) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "auto";
    const stop = () => { clearTimeout(timer); v.removeAttribute("src"); v.load(); };
    const fail = (err) => { stop(); reject(err); };
    const timer = setTimeout(() => fail(new Error("video took too long to open")), 60000);
    v.onerror = () => fail(new Error("this browser can't play this video"));
    v.onloadeddata = async () => {
      v.onloadeddata = null;
      try {
        const d = Number.isFinite(v.duration) ? v.duration : 0;
        const scale = Math.min(1, MAX_SIDE / Math.max(v.videoWidth, v.videoHeight));
        const size = { resizeWidth: Math.round(v.videoWidth * scale), resizeHeight: Math.round(v.videoHeight * scale), resizeQuality: "high" };
        const frames = [];
        for (const at of VIDEO_POINTS) {
          const seeked = new Promise((r) => v.addEventListener("seeked", r, { once: true }));
          v.currentTime = d * at;
          await seeked;
          frames.push(await createImageBitmap(v, size));
        }
        stop();
        resolve(frames);
      } catch (err) { fail(err); }
    };
    v.src = url;
  });
}

async function thumbnail(bitmap, width = 360) {
  const h = Math.round((bitmap.height / bitmap.width) * width);
  const c = new OffscreenCanvas(width, h);
  c.getContext("2d").drawImage(bitmap, 0, 0, width, h);
  const blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.72 });
  return new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });
}

async function analyzeImage(item) {
  const r = await fetch(item.url);
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  const bitmap = await decode(await r.blob());
  item.t1 = performance.now();
  try {
    item.analysis = await eye.analyze(bitmap, PARTS);
    item.faces = await embedFaces(bitmap, item.analysis);
  } finally {
    bitmap.close();
  }
}

// A video counts as one item: its faces are the faces in all its frames, its look is the frame with most faces.
async function analyzeVideo(item) {
  const frames = await videoFrames(item.url);
  item.t1 = performance.now();
  try {
    let best = null;
    const perFrame = [];
    for (const f of frames) {
      const a = await eye.analyze(f, PARTS);
      perFrame.push(await embedFaces(f, a));
      if (!best || (a.faces?.length ?? 0) > (best.a.faces?.length ?? 0)) best = { a, f, k: perFrame.length - 1 };
    }
    // t marks faces from the thumbnail frame: only their boxes line up with the saved thumbnail.
    item.faces = perFrame.flatMap((faces, k) => faces.map((x) => ({ ...x, t: k === best.k })));
    item.thumb = await thumbnail(best.f);
    item.analysis = best.a;
  } finally {
    frames.forEach((f) => f.close());
  }
}

// ---------- saving progress ----------

let saveChain = Promise.resolve();
let saveTimer = 0;
function scheduleSave(delay = 3000) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveChain = saveChain.then(save); }, delay);
}

async function save() {
  const out = { v: STATE_VERSION, names, items: {} };
  for (const it of items) {
    if (!it.analysis) continue;
    out.items[it.path] = {
      a: it.analysis,
      faces: it.faces.map((f) => ({ box: f.box, q: f.q, t: f.t, e: toB64(f.e) })),
      thumb: it.thumb ?? undefined,
    };
  }
  try {
    await getJson("/api/state", { method: "PUT", body: JSON.stringify(out) });
    $("saved").textContent = "progress saved";
  } catch (err) {
    console.error(err);
    $("saved").textContent = "could not save progress";
  }
}

// ---------- pipeline ----------

async function run() {
  if (running) return;
  running = true;
  $("export").disabled = true;
  await eyeReady;
  if (!eye) { running = false; return; }
  // Time from the first photo the model sees, not from the start, so model loading isn't counted.
  startedAt = performance.now();
  runStartDone = doneCount;
  tick();
  // A few photos in flight at once: one decodes while others run on the GPU,
  // which keeps the GPU busy (about 2.5x the throughput of one at a time on an M-series Mac).
  $("lanes-n").textContent = LANES;
  $("summary").hidden = true;
  perf.rateSamples = [];
  perf.peak = 0;
  await Promise.all(Array.from({ length: LANES }, (_, i) => lane(i)));
  finishedAt = performance.now();
  running = false;
  recompute();
  render();
  updateStats();
  drawCharts();
  renderMeta();
  renderSummary();
  scheduleSave(0);
  $("export").disabled = false;
}

async function lane(laneIndex) {
  while (queue.length) {
    const item = queue.shift();
    item.lane = laneIndex;
    item.t0 = performance.now();
    try {
      await (item.video ? analyzeVideo(item) : analyzeImage(item));
      item.t2 = performance.now();
      item.ms = item.t2 - item.t1;
      perf.bytes += item.size;
    } catch (err) {
      item.t2 = performance.now();
      item.t1 ??= item.t2;
      item.error = err;
      console.warn(item.path, err);
    }
    doneCount++;
    updateTile(item);
    if (doneCount % 100 === 0) { recompute(); scheduleSave(); }
    scheduleRender();
  }
}

function recompute() {
  const done = items.filter((it) => it.analysis);
  // Only camera photos count as bursts; two receipts from the same shop aren't duplicates to delete.
  const photos = done.filter(isStill);
  duplicateGroups = Eye.duplicates(photos.map((it) => it.analysis), { dates: photos.map((it) => dateOf(it.path)) })
    .map((g) => g.map((i) => photos[i].index));
  duplicateExtras = new Set(duplicateGroups.flatMap((g) => g.slice(1)));

  const ranked = photos
    .filter((it) => !it.analysis.has("blurry") && !eyesClosed(it.analysis) && !duplicateExtras.has(it.index) && it.analysis.scores)
    .sort((a, b) => b.analysis.scores.aesthetic - a.analysis.scores.aesthetic);
  bestShots = new Set(ranked.slice(0, Math.max(6, Math.round(photos.length * 0.1))).map((it) => it.index));
  recomputePeople();
  for (const it of done) updateTile(it);
}

function recomputePeople() {
  const all = [];
  for (const it of items) it.faces.forEach((f, k) => all.push({ ...f, item: it.index, key: `${it.path}#${k}` }));
  people = clusterFaces(all).map((members, id) => {
    const faces = members.map((i) => all[i]); // best face first
    const tally = {};
    for (const f of faces) if (names[f.key]) tally[names[f.key]] = (tally[names[f.key]] ?? 0) + 1;
    const name = Object.entries(tally).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
    const cover = faces.find((f) => !items[f.item].video || f.t) ?? faces[0];
    return { id, faces, items: new Set(faces.map((f) => f.item)), name, cover };
  }).sort((a, b) => b.items.size - a.items.size);
  indexFriends();
  friendsVersion++;
}

function indexFriends() {
  friendsByItem = new Map();
  for (const p of people) {
    if (!p.name) continue;
    for (const i of p.items) {
      if (!friendsByItem.has(i)) friendsByItem.set(i, new Set());
      friendsByItem.get(i).add(p.name);
    }
  }
}

function nameGroup(person, value) {
  const name = value.trim().replace(/\s+/g, " ");
  for (const f of person.faces) {
    if (name) names[f.key] = name;
    else delete names[f.key];
  }
  person.name = name;
  indexFriends();
  friendsVersion++;
  items.forEach(updateTile);
  scheduleSave(300);
  render();
}

// ---------- rendering ----------

function makeTile(item) {
  const el = document.createElement("div");
  el.className = "tile";
  el.tabIndex = 0;
  el.setAttribute("role", "button");
  el.innerHTML = `<img loading="lazy" decoding="async" alt="" draggable="false">
    <span class="reveal" role="button" tabindex="0" title="Show in Finder" aria-label="Show in Finder">${FINDER_ICON}</span>`;
  if (!item.video) el.querySelector("img").src = `${item.url}&thumb`;
  el.title = item.path;
  el.item = item;
  el.draggable = true;
  el.addEventListener("dragstart", (e) => dragOut(e, item, el.querySelector("img")));
  el.addEventListener("click", (e) => (e.target.closest(".reveal") ? reveal(item) : openViewer(item)));
  el.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    e.target.closest(".reveal") ? reveal(item) : openViewer(item);
  });
  return el;
}

function updateTile(item) {
  const el = item.tile;
  const a = item.analysis;
  const img = el.querySelector("img");
  if (item.video && item.thumb && img.getAttribute("src") !== item.thumb) img.src = item.thumb;
  el.classList.toggle("done", !!a || !!item.error);
  el.querySelectorAll(".badge, .flags, .ms").forEach((n) => n.remove());
  if (item.error) {
    el.insertAdjacentHTML("beforeend", `<span class="badge">unreadable</span>`);
    return;
  }
  if (item.video) el.insertAdjacentHTML("beforeend", `<span class="badge video">▶ video</span>`);
  if (!a) return;
  if (!item.video && a.kind && a.kind !== "photo") {
    el.insertAdjacentHTML("beforeend", `<span class="badge ${a.kind}">${a.kind.replaceAll("_", " ")}</span>`);
  }
  const flags = [];
  for (const n of friendsByItem.get(item.index) ?? []) flags.push(`<span class="flag friend">${escape(n)}</span>`);
  if (isStill(item) && a.has("blurry")) flags.push(`<span class="flag">blurry</span>`);
  if (duplicateExtras.has(item.index)) flags.push(`<span class="flag">duplicate</span>`);
  if (view === "dupes" && duplicateGroups.some((g) => g[0] === item.index)) flags.push(`<span class="flag keep">keep</span>`);
  if (view === "best" && a.scores) flags.push(`<span class="flag score">★ ${Math.round(a.scores.aesthetic * 100)}</span>`);
  if (flags.length) el.insertAdjacentHTML("beforeend", `<span class="flags">${flags.join("")}</span>`);
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

function matching(cat) {
  return items.filter((it) => it.analysis && cat.test(it.analysis, it));
}

function renderChips() {
  const nav = $("chips");
  if (!nav.children.length) {
    for (const cat of CATEGORIES) {
      const b = document.createElement("button");
      b.className = "chip";
      b.dataset.id = cat.id;
      b.innerHTML = `<span>${cat.label}</span><span class="n">0</span>`;
      b.addEventListener("click", () => { view = cat.id; selected = null; friendsVersion++; items.forEach(updateTile); render(); });
      nav.append(b);
    }
  }
  for (const cat of CATEGORIES) {
    const b = nav.querySelector(`[data-id="${cat.id}"]`);
    const n = cat.id === "all" ? items.length : matching(cat).length;
    const label = b.querySelector(".n");
    if (lastCounts[cat.id] !== n) {
      label.textContent = n;
      if (lastCounts[cat.id] !== undefined && cat.id !== "all") {
        b.classList.remove("bump"); void b.offsetWidth; b.classList.add("bump");
      }
      lastCounts[cat.id] = n;
    }
    b.setAttribute("aria-pressed", String(view === cat.id));
    // Friends is where naming happens, so it never looks disabled.
    b.classList.toggle("empty", n === 0 && cat.id !== "all" && cat.id !== "friends");
  }
}

function grid(list) {
  const g = document.createElement("div");
  g.className = "grid";
  g.append(...list.map((it) => it.tile));
  return g;
}

const DAY = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** Photos-style library: oldest first, one section per day. */
function gallery(list) {
  const box = document.createElement("div");
  box.className = "gallery";
  const days = new Map();
  for (const it of [...list].sort((a, b) => a.t - b.t || a.index - b.index)) {
    const key = it.t ? DAY.format(it.t * 1000) : "No date";
    (days.get(key) ?? days.set(key, []).get(key)).push(it);
  }
  for (const [day, its] of days) {
    const sec = document.createElement("section");
    sec.className = "day";
    sec.innerHTML = `<h3>${escape(day)} <span>${its.length}</span></h3>`;
    sec.append(grid(its));
    box.append(sec);
  }
  return box;
}

function faceThumb(face, size = 96) {
  const it = items[face.item];
  const el = document.createElement("span");
  el.className = "face";
  const w = face.box.x1 - face.box.x0, h = face.box.y1 - face.box.y0;
  Object.assign(el.style, {
    width: `${size}px`,
    height: `${size}px`,
    backgroundImage: `url("${it.video ? it.thumb : it.url}")`,
    backgroundSize: `${100 / w}% ${100 / h}%`,
    backgroundPosition: `${w < 1 ? (face.box.x0 / (1 - w)) * 100 : 0}% ${h < 1 ? (face.box.y0 / (1 - h)) * 100 : 0}%`,
  });
  return el;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function renderFriends() {
  const box = document.createElement("div");
  box.className = "friends";

  // Everyone named so far, with all their groups joined.
  const named = new Map();
  for (const p of people) {
    if (!p.name) continue;
    const f = named.get(p.name) ?? { items: new Set(), cover: p.cover };
    p.items.forEach((i) => f.items.add(i));
    named.set(p.name, f);
  }
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = running
    ? "Faces are still being found; the groups below grow as photos are analysed. You can start naming now."
    : "Each card is one person as the app sees them, biggest first. Type a name and press Enter. Give two cards the same name to join them. Leave strangers blank.";
  box.append(hint);

  if (named.size) {
    const row = document.createElement("div");
    row.className = "named";
    for (const [name, f] of [...named].sort((a, b) => b[1].items.size - a[1].items.size)) {
      const b = document.createElement("button");
      b.className = "chip";
      b.setAttribute("aria-pressed", String(selected?.type === "friend" && selected.name === name));
      b.append(faceThumb(f.cover, 28));
      b.insertAdjacentHTML("beforeend", `<span>${escape(name)}</span><span class="n">${f.items.size}</span>`);
      b.addEventListener("click", () => { selected = { type: "friend", name }; friendsVersion++; render(); showSelection(); });
      row.append(b);
    }
    box.append(row);
  }

  const list = document.createElement("datalist");
  list.id = "friend-names";
  for (const name of named.keys()) list.append(new Option(name));
  box.append(list);

  const cards = document.createElement("div");
  cards.className = "people";
  const shown = people.filter((p) => p.items.size >= 2).slice(0, 200);
  for (const p of shown) {
    const card = document.createElement("div");
    card.className = "person";
    card.classList.toggle("on", selected?.type === "group" && selected.id === p.id);
    const face = document.createElement("button");
    face.className = "face-btn";
    face.title = "Show these photos";
    face.append(faceThumb(p.cover));
    face.addEventListener("click", () => { selected = { type: "group", id: p.id }; friendsVersion++; render(); showSelection(); });
    const input = document.createElement("input");
    input.setAttribute("list", "friend-names");
    input.placeholder = "Name…";
    input.value = p.name;
    input.addEventListener("change", () => nameGroup(p, input.value));
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); });
    const n = document.createElement("span");
    n.className = "count";
    n.textContent = plural(p.items.size, "photo");
    card.append(face, input, n);
    cards.append(card);
  }
  box.append(cards);
  const rest = people.length - shown.length;
  if (rest > 0) {
    const note = document.createElement("p");
    note.className = "hint";
    note.textContent = `${plural(rest, "more face")} seen in only one photo each (mostly strangers) are not shown.`;
    box.append(note);
  }

  if (selected) {
    const its = selected.type === "group"
      ? [...(people.find((p) => p.id === selected.id)?.items ?? [])]
      : items.filter((it) => friendsByItem.get(it.index)?.has(selected.name)).map((it) => it.index);
    const h = document.createElement("h3");
    h.className = "sel-title";
    h.textContent = selected.type === "friend" ? `${selected.name} · ${plural(its.length, "photo")}` : plural(its.length, "photo");
    box.append(h, grid(its.sort((a, b) => a - b).map((i) => items[i])));
  }
  return box;
}

// The chosen person's photos are listed under all the cards; bring them into view.
const showSelection = () => document.querySelector(".sel-title")?.scrollIntoView({ behavior: "smooth", block: "start" });

function render() {
  renderChips();
  updateStats();
  const host = $("view");
  const cat = CATEGORIES.find((c) => c.id === view);
  let content;

  if (view === "all") {
    content = gallery(items);
  } else if (view === "friends") {
    // Rebuild only when something changed, and never under someone typing a name.
    if (host.dataset.friendsVersion === String(friendsVersion)) return;
    if (host.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
    content = renderFriends();
  } else if (view === "dupes") {
    content = document.createElement("div");
    content.className = "groups";
    duplicateGroups.forEach((g, i) => {
      const box = document.createElement("div");
      box.className = "group";
      box.innerHTML = `<h3>Burst ${i + 1} · ${g.length} near-identical photos · keeping the best one</h3>`;
      box.append(grid(g.map((idx) => items[idx])));
      content.append(box);
    });
  } else if (view === "best") {
    content = grid(matching(cat).sort((a, b) => b.analysis.scores.aesthetic - a.analysis.scores.aesthetic));
  } else {
    content = gallery(matching(cat));
  }

  if (view !== "all" && view !== "friends" && !content.querySelector(".tile")) {
    content = document.createElement("p");
    content.className = "empty-note";
    content.textContent = running ? "Nothing here yet…" : "Nothing in this folder.";
  }
  host.replaceChildren(content);
  host.dataset.friendsVersion = view === "friends" ? String(friendsVersion) : "";
}

function updateStats() {
  const end = running || !finishedAt ? performance.now() : finishedAt;
  const elapsed = startedAt ? (end - startedAt) / 1000 : 0;
  $("s-done").textContent = doneCount;
  $("s-total").textContent = `/ ${items.length}`;
  $("s-time").textContent = elapsed.toFixed(1);
  $("s-rate").textContent = elapsed > 0 ? ((doneCount - runStartDone) / elapsed).toFixed(1) : "0";
  const ran = doneCount - runStartDone;
  $("s-ms").textContent = ran ? Math.round((elapsed * 1000) / ran) : 0;
  $("progress").style.width = items.length ? `${(doneCount / items.length) * 100}%` : "0";
}

function tick() {
  updateStats();
  sampleRate();
  drawCharts();
  if (running) requestAnimationFrame(tick);
}

// ---------- performance panel ----------

const RATE_WINDOW = 1000; // photos/s over the last second

function sampleRate() {
  const now = performance.now();
  const recent = items.filter((it) => it.t2 && it.t2 > now - RATE_WINDOW && it.t2 >= startedAt).length;
  // Always divide by the full window: it ramps up from zero instead of spiking when the first batch lands together.
  const rate = (recent * 1000) / RATE_WINDOW;
  perf.rateSamples.push({ t: now - startedAt, rate });
  perf.peak = Math.max(perf.peak, rate);
  $("peak").textContent = `peak ${perf.peak.toFixed(1)}/s`;
}

function css(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function canvasCtx(id) {
  const c = $(id);
  const dpr = devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return { g, w, h };
}

function drawCharts() {
  const end = running ? performance.now() : finishedAt;
  const total = Math.max(2000, end - startedAt);
  drawRate(total);
  drawLanes(total);
}

function drawRate(total) {
  const { g, w, h } = canvasCtx("c-rate");
  const pts = perf.rateSamples;
  const top = Math.max(4, Math.ceil(perf.peak * 1.25));
  const x = (t) => (t / total) * w;
  const y = (r) => h - 4 - (r / top) * (h - 18);

  g.strokeStyle = css("--line");
  g.fillStyle = css("--muted");
  g.font = '11px "JetBrains Mono", monospace';
  g.lineWidth = 1;
  for (const r of [top / 2, top]) {
    const yy = Math.round(y(r)) + 0.5;
    g.beginPath(); g.moveTo(0, yy); g.lineTo(w, yy); g.stroke();
    g.fillText(`${Math.round(r)}/s`, 4, yy - 4);
  }
  if (pts.length < 2) return;

  const accent = css("--accent-2");
  const grad = g.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, `${accent}59`); // ~35% alpha; --accent-2 is a 6-digit hex
  grad.addColorStop(1, `${accent}00`);
  g.beginPath();
  g.moveTo(x(pts[0].t), h);
  for (const p of pts) g.lineTo(x(p.t), y(p.rate));
  g.lineTo(x(pts.at(-1).t), h);
  g.closePath();
  g.fillStyle = grad;
  g.fill();

  g.beginPath();
  pts.forEach((p, i) => (i ? g.lineTo(x(p.t), y(p.rate)) : g.moveTo(x(p.t), y(p.rate))));
  g.strokeStyle = accent;
  g.lineWidth = 2;
  g.stroke();
}

function drawLanes(total) {
  const { g, w, h } = canvasCtx("c-lanes");
  const rows = LANES;
  const gap = 4;
  const rowH = (h - gap * (rows - 1)) / rows;
  const now = performance.now();
  const x = (t) => ((t - startedAt) / total) * w;

  g.fillStyle = css("--panel-2");
  for (let r = 0; r < rows; r++) g.fillRect(0, r * (rowH + gap), w, rowH);

  const accent = css("--accent");
  for (const it of items) {
    if (it.lane == null || it.t0 < startedAt) continue;
    const yy = it.lane * (rowH + gap);
    const decodeEnd = it.t1 ?? now;
    g.fillStyle = "#3a4152";
    g.fillRect(x(it.t0), yy, Math.max(1, x(decodeEnd) - x(it.t0)), rowH);
    if (it.t1) {
      g.fillStyle = it.error ? css("--bad") : accent;
      g.globalAlpha = it.t2 ? 1 : 0.55;
      g.fillRect(x(it.t1) + 0.5, yy, Math.max(1, x(it.t2 ?? now) - x(it.t1) - 1), rowH);
      g.globalAlpha = 1;
    }
  }
}

function fmtBytes(n) {
  return n > 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${(n / 1e6).toFixed(1)} MB`;
}

function renderMeta() {
  const chips = [
    ["Runtime", perf.backend === "webgpu" ? "LiteRT.js · WebGPU" : "LiteRT.js · WebAssembly"],
    perf.gpu && ["GPU", perf.gpu],
    ["Model ready", `${(perf.loadMs / 1000).toFixed(1)} s`],
    ["One photo alone", `${Math.round(perf.singleMs)} ms`],
    ["In flight", `${LANES} photos`],
    ["Analyzed at", `${MAX_SIDE}px`],
    perf.bytes && ["Read", fmtBytes(perf.bytes)],
    ["Uploaded", "0 photos"],
  ].filter(Boolean);
  $("meta").innerHTML = chips.map(([k, v]) => `<span>${k} <b>${escape(v)}</b></span>`).join("");
}

function renderSummary() {
  const ran = items.filter((it) => it.t0 >= startedAt && it.t2);
  if (!ran.length) return;
  const secs = (finishedAt - startedAt) / 1000;
  const rate = ran.length / secs;
  $("summary").innerHTML = `
    <h2><b>${ran.length} photos and videos</b> sorted in <b>${secs >= 90 ? `${Math.round(secs / 60)} min` : `${secs.toFixed(1)} s`}</b></h2>
    <div class="facts">
      <div class="fact"><b>${rate.toFixed(1)}</b><span>per second</span></div>
      <div class="fact"><b>${people.filter((p) => p.items.size >= 2).length}</b><span>people seen more than once</span></div>
      <div class="fact"><b>${items.filter((it) => it.error).length}</b><span>could not be read</span></div>
      <div class="fact"><b>0</b><span>photos uploaded</span></div>
    </div>
    <p class="hint">Next: open <b>Friends</b> and name everyone, then press <b>Copy into folders</b>.</p>`;
  $("summary").hidden = false;
}

addEventListener("resize", () => { if (startedAt) drawCharts(); });

// ---------- detail panel ----------

const pct = (v) => `${Math.round(v * 100)}`;

function showDetail(item) {
  const a = item.analysis;
  $("detail-img").src = item.video ? (item.thumb ?? "") : item.url;
  const body = $("detail-body");
  if (!a) {
    body.innerHTML = `<h2>${escape(item.path)}</h2><p class="empty-note">${item.error ? `Could not read this file: ${escape(item.error.message ?? "")}` : "Not analyzed yet."}</p>`;
  } else {
    const tags = Object.entries(a.confidences).filter(([, v]) => v >= 0.5).sort((x, y) => y[1] - x[1]).slice(0, 14);
    const meters = tags.map(([k, v]) =>
      `<div class="meter"><span>${k.replaceAll("_", " ")}</span><i><b style="width:${pct(v)}%"></b></i><span>${pct(v)}%</span></div>`).join("");
    const s = a.scores;
    body.innerHTML = `
      <h2>${escape(item.path)}</h2>
      <div class="kv">
        <span>Goes to</span><span>${groupsOf(item).map(escape).join(", ")}</span>
        <span>Type</span><span>${item.video ? "video" : a.kind ?? "—"}</span>
        <span>Model latency</span><span>${Math.round(item.ms)} ms</span>
        <span>Faces</span><span>${a.faces?.length ?? 0} found, ${item.faces.length} clear enough to recognise</span>
        ${s ? `<span>Aesthetic</span><span>${pct(s.aesthetic)} / 100</span>
        <span>Keeper</span><span>${pct(s.keeper)} / 100</span>` : ""}
      </div>
      <h2>Tags</h2>${meters || `<p class="empty-note">No confident tags.</p>`}`;
  }
  $("detail").hidden = false;
}

function escape(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

$("detail-close").addEventListener("click", () => { $("detail").hidden = true; });
addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("detail").hidden) $("detail").hidden = true;
  else closeViewer();
});

// ---------- viewer, Finder, drag-out ----------

const FINDER_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", heif: "image/heif", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime" };
const fileName = (item) => item.path.split("/").pop();

function reveal(item) {
  fetch("/api/reveal", { method: "POST", body: JSON.stringify({ p: item.path }) })
    .then((r) => { if (!r.ok) throw new Error(r.status); })
    .catch((err) => console.warn("Show in Finder failed", item.path, err));
}

// Chrome turns a DownloadURL drag into a real file when it's dropped on Finder or another app:
// the original bytes at full size (HEIC stays HEIC), not the thumbnail on screen.
function dragOut(e, item, img) {
  const name = fileName(item);
  const type = MIME[name.split(".").pop().toLowerCase()] ?? "application/octet-stream";
  e.dataTransfer.setData("DownloadURL", `${type}:${name}:${location.origin}${item.url}&raw`);
  e.dataTransfer.effectAllowed = "copy";
  if (img?.complete && img.naturalWidth) e.dataTransfer.setDragImage(img, img.offsetWidth / 2, img.offsetHeight / 2);
}

let viewing = null; // { list, i }

function openViewer(item) {
  const list = [...$("view").querySelectorAll(".tile")].map((t) => t.item);
  viewing = { list, i: Math.max(0, list.indexOf(item)) };
  $("viewer").hidden = false;
  document.body.classList.add("viewing");
  showViewed();
}

function closeViewer() {
  if (!viewing) return;
  $("v-stage").replaceChildren(); // stops a playing video
  $("viewer").hidden = true;
  document.body.classList.remove("viewing");
  viewing.list[viewing.i]?.tile.focus({ preventScroll: true });
  viewing = null;
}

function step(d) {
  if (!viewing) return;
  const i = viewing.i + d;
  if (i < 0 || i >= viewing.list.length) return;
  viewing.i = i;
  showViewed();
}

function showViewed() {
  const { list, i } = viewing;
  const item = list[i];
  let media;
  if (item.video) {
    media = document.createElement("video");
    Object.assign(media, { src: item.url, controls: true, autoplay: true, playsInline: true });
    if (item.thumb) media.poster = item.thumb;
  } else {
    media = document.createElement("img");
    media.src = item.url;
    media.alt = fileName(item);
  }
  media.draggable = true;
  media.addEventListener("dragstart", (e) => dragOut(e, item, media.tagName === "IMG" ? media : null));
  $("v-stage").replaceChildren(media);
  $("v-name").textContent = fileName(item);
  $("v-date").textContent = item.t ? new Date(item.t * 1000).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short", timeZone: "UTC" }) : "";
  $("v-pos").textContent = `${i + 1} / ${list.length}`;
  $("v-prev").disabled = i === 0;
  $("v-next").disabled = i === list.length - 1;
  if (!$("detail").hidden) showDetail(item);
  for (const n of [list[i - 1], list[i + 1]]) if (n && !n.video) new Image().src = n.url; // next photo opens instantly
}

$("v-prev").addEventListener("click", () => step(-1));
$("v-next").addEventListener("click", () => step(1));
$("v-close").addEventListener("click", closeViewer);
$("v-finder").addEventListener("click", () => viewing && reveal(viewing.list[viewing.i]));
$("v-info").addEventListener("click", () => {
  if (!viewing) return;
  if ($("detail").hidden) showDetail(viewing.list[viewing.i]);
  else $("detail").hidden = true;
});
$("v-stage").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeViewer(); });
addEventListener("keydown", (e) => {
  if (!viewing || e.target.closest?.("input, textarea")) return;
  if (e.key === "ArrowLeft") step(-1);
  else if (e.key === "ArrowRight") step(1);
  else if (e.key === "i" || e.key === "I") $("v-info").click();
});

const zoom = $("zoom");
const applyZoom = () => document.documentElement.style.setProperty("--tile", `${zoom.value}px`);
zoom.value = localStorage.getItem("tile-size") ?? zoom.value;
applyZoom();
zoom.addEventListener("input", () => { applyZoom(); localStorage.setItem("tile-size", zoom.value); });

// ---------- copy into folders ----------

async function exportAll() {
  const groups = {};
  for (const it of items) for (const g of groupsOf(it)) (groups[g] ??= []).push(it.path);
  const friendCount = new Set(people.filter((p) => p.name).map((p) => p.name)).size;
  const lines = Object.entries(groups).sort((a, b) => b[1].length - a[1].length).map(([g, l]) => `  ${g}: ${l.length}`);
  const ok = confirm(
    `Copy into ${root}/_sorted/ ?\n\n${lines.join("\n")}\n\n` +
    (friendCount ? "" : "No friends are named yet, so every photo with faces goes to “Other people”.\n\n") +
    "Your original files stay where they are. On an APFS drive the copies are clones and take almost no extra space.",
  );
  if (!ok) return;
  await saveChain;
  const r = await getJson("/api/export", { method: "POST", body: JSON.stringify({ groups }) }).catch((err) => ({ error: err.message }));
  if (r.error) { $("export-status").textContent = r.error; return; }
  $("export").disabled = true;
  const poll = async () => {
    const j = await getJson("/api/export");
    $("export-status").textContent = j.running
      ? `Copying… ${j.done} / ${j.total}`
      : `Done: ${j.copied} copied${j.skipped ? `, ${j.skipped} already there` : ""}${j.errors.length ? `, ${j.errors.length} failed (see console)` : ""} → ${j.out}`;
    if (j.running) setTimeout(poll, 500);
    else { $("export").disabled = false; if (j.errors.length) console.warn("copy errors", j.errors); }
  };
  poll();
}

$("export").addEventListener("click", exportAll);

// Start downloading the models right away; the file list loads meanwhile.
eyeReady = initModel().catch((err) => {
  console.error(err);
  $("load").hidden = false;
  $("load-text").textContent = `Could not load the models: ${err.message}`;
  $("backend").textContent = "error";
});
start();
