// node faces.test.mjs — checks the face alignment maths, grouping and the save format.
import assert from "node:assert/strict";
import { similarityTransform, clusterFaces, normalize, toB64, fromB64 } from "./src/faces.js";

// A known rotation (30°), scale (2) and shift is recovered exactly.
const ang = Math.PI / 6, sc = 2, src = [[10, 20], [40, 22], [25, 40], [12, 60], [38, 61]];
const dst = src.map(([x, y]) => [sc * (Math.cos(ang) * x - Math.sin(ang) * y) + 5, sc * (Math.sin(ang) * x + Math.cos(ang) * y) - 7]);
const t = similarityTransform(src, dst);
assert.ok(Math.abs(t.a - sc * Math.cos(ang)) < 1e-9 && Math.abs(t.b - sc * Math.sin(ang)) < 1e-9);
assert.ok(Math.abs(t.tx - 5) < 1e-9 && Math.abs(t.ty + 7) < 1e-9);

// Two people, a few noisy faces each, plus one stranger: three groups, biggest first.
const rnd = ((s) => () => (s = (s * 16807) % 2147483647) / 2147483647)(7);
const person = () => normalize(Float32Array.from({ length: 128 }, () => rnd() - 0.5));
const near = (p) => normalize(p.map((x) => x + (rnd() - 0.5) * 0.05));
const A = person(), B = person();
const faces = [near(A), near(B), near(A), near(A), near(B), person()].map((e, i) => ({ e, q: 1 - i / 10 }));
const groups = clusterFaces(faces);
assert.deepEqual(groups.map((g) => [...g].sort()), [[0, 2, 3], [1, 4], [5]]);

// Embeddings survive the base64 round trip.
assert.deepEqual([...fromB64(toB64(A))], [...A]);
console.log("faces.test.mjs: all checks passed");
