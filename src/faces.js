// Who is who: Eye finds faces and their 5 landmarks; OpenCV's SFace turns each aligned face
// into 128 numbers, and faces whose numbers point the same way are grouped as one person.
import * as ort from "onnxruntime-web";

// Where SFace (and ArcFace) expect the eyes, nose tip and mouth corners in a 112x112 crop.
const REF = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];
const SIZE = 112;
const MIN_FACE_PX = 36; // smaller faces are mostly strangers in the background, and embed poorly
const MAX_YAW = 55;

let session = null;
// ONNX Runtime Web can't run one session twice at the same time, and photos are analysed in parallel lanes.
let gate = Promise.resolve();
function runSession(feeds) {
  const result = gate.then(() => session.run(feeds));
  gate = result.catch(() => {});
  return result;
}

export async function loadFaceModel(url = "/models/sface.onnx") {
  ort.env.logLevel = "error"; // the model lists its weights as inputs, which floods the console with warnings
  ort.env.wasm.wasmPaths = new URL("ort/", location.href).href;
  session = await ort.InferenceSession.create(url, { executionProviders: ["wasm"], logSeverityLevel: 3 });
}

/** Least-squares rotation + uniform scale + shift taking `src` points onto `dst`: x' = a·x − b·y + tx, y' = b·x + a·y + ty. */
export function similarityTransform(src, dst) {
  const n = src.length;
  let sx = 0, sy = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { sx += src[i][0]; sy += src[i][1]; dx += dst[i][0]; dy += dst[i][1]; }
  sx /= n; sy /= n; dx /= n; dy /= n;
  let num1 = 0, num2 = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const xs = src[i][0] - sx, ys = src[i][1] - sy, xd = dst[i][0] - dx, yd = dst[i][1] - dy;
    num1 += xs * xd + ys * yd;
    num2 += xs * yd - ys * xd;
    den += xs * xs + ys * ys;
  }
  const a = num1 / den, b = num2 / den;
  return { a, b, tx: dx - (a * sx - b * sy), ty: dy - (b * sx + a * sy) };
}

const canvas = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(SIZE, SIZE) : null;
const ctx = canvas?.getContext("2d", { willReadFrequently: true });

/**
 * Faces in one decoded image worth recognising, each with a unit-length 128-number embedding.
 * `box` is a square around the face in [0, 1] of the image, for showing a face thumbnail.
 */
export async function embedFaces(bitmap, analysis) {
  const out = [];
  const W = bitmap.width, H = bitmap.height;
  for (const [i, face] of (analysis.faces ?? []).entries()) {
    const { box, landmarks, pose } = face;
    const wPx = (box.x1 - box.x0) * W, hPx = (box.y1 - box.y0) * H;
    if (Math.min(wPx, hPx) < MIN_FACE_PX || landmarks?.length !== 5 || Math.abs(pose?.yaw ?? 0) > MAX_YAW) continue;
    // Statues, paintings and faces on screens aren't friends (Vietnam has a lot of Buddhas).
    if ((analysis.details?.faces?.[i]?.isReal ?? 1) < 0.5) continue;

    const t = similarityTransform(landmarks.map((p) => [p.x * W, p.y * H]), REF);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, SIZE, SIZE);
    ctx.setTransform(t.a, t.b, -t.b, t.a, t.tx, t.ty);
    ctx.drawImage(bitmap, 0, 0);
    const px = ctx.getImageData(0, 0, SIZE, SIZE).data;

    // SFace takes RGB, 0–255, channels first (OpenCV's blobFromImage with swapRB).
    const plane = SIZE * SIZE;
    const input = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      input[i] = px[i * 4];
      input[plane + i] = px[i * 4 + 1];
      input[2 * plane + i] = px[i * 4 + 2];
    }
    const res = await runSession({ data: new ort.Tensor("float32", input, [1, 3, SIZE, SIZE]) });
    out.push({ box: squareBox(box, W, H), e: normalize(Float32Array.from(res.fc1.data)), q: face.quality ?? 0 });
  }
  return out;
}

function squareBox(b, W, H) {
  const cx = ((b.x0 + b.x1) / 2) * W, cy = ((b.y0 + b.y1) / 2) * H;
  const side = Math.min(Math.max((b.x1 - b.x0) * W, (b.y1 - b.y0) * H) * 1.4, W, H);
  const w = side / W, h = side / H;
  const x0 = Math.min(Math.max(cx / W - w / 2, 0), 1 - w), y0 = Math.min(Math.max(cy / H - h / 2, 0), 1 - h);
  return { x0, y0, x1: x0 + w, y1: y0 + h };
}

export function normalize(v) {
  let s = 0;
  for (const x of v) s += x * x;
  s = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= s;
  return v;
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * Groups faces into people. Best faces go first and seed the groups; each next face joins the group
 * whose average face it matches best, if that match is above `threshold`, else it starts a new group.
 * A strict threshold splits one friend into a few groups (fixed by giving them the same name)
 * rather than mixing two friends into one.
 * faces: [{ e: Float32Array, q: number }] → groups of face indexes, biggest first.
 */
export function clusterFaces(faces, threshold = 0.42) {
  const order = faces.map((_, i) => i).sort((a, b) => faces[b].q - faces[a].q || a - b);
  const groups = [];
  for (const i of order) {
    const e = faces[i].e;
    let best = null, bestSim = threshold;
    for (const g of groups) {
      const s = dot(g.mean, e);
      if (s > bestSim) { bestSim = s; best = g; }
    }
    if (best) {
      best.members.push(i);
      for (let k = 0; k < e.length; k++) best.sum[k] += e[k];
      best.mean = normalize(Float32Array.from(best.sum));
    } else {
      groups.push({ members: [i], sum: Float32Array.from(e), mean: Float32Array.from(e) });
    }
  }
  return groups.map((g) => g.members).sort((a, b) => b.length - a.length);
}

// Embeddings are saved as base64 so the progress file stays small.
export function toB64(f32) {
  const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromB64(s) {
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}
