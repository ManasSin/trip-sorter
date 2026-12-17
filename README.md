# Trip Sorter

Sort a trip's photos **and videos** by friend, right on your Mac. Name each friend once, press one button, and every photo they're in is copied into their own folder. Scenery shots go to their own folder too. Nothing is uploaded anywhere.

> Built on **[Eye Photo Sorter](https://github.com/andrisgauracs/eye-photo-sorter) by [Andris Gauračs](https://github.com/andrisgauracs)**, which runs Desert Ant Labs' on-device **Eye** model in the browser. Trip Sorter adds face recognition, video support, naming friends, saved progress and copying into folders. See [Credits](#credits).

**AI coding agents:** follow [AGENTS.md](AGENTS.md). It sets the repo up in one pass and verifies every step.

---

## Contents

- [Quick start](#quick-start)
- [Requirements](#requirements)
- [Using it](#using-it)
- [Where the photos go](#where-the-photos-go)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Project layout](#project-layout)
- [Local API](#local-api)
- [Files the app writes](#files-the-app-writes)
- [Development](#development)
- [Troubleshooting](#troubleshooting)
- [Setup for AI agents](#setup-for-ai-agents)
- [Credits](#credits)
- [License](#license)

## Quick start

```bash
git clone https://github.com/ManasSin/trip-sorter.git
cd trip-sorter
npm run setup                                   # installs packages, downloads the face model, runs the tests
PHOTOS_DIR="/path/to/trip-photos" npm run dev   # then open http://localhost:5173 in Chrome
```

No photos of your own to hand? Try it on the included samples:

```bash
PHOTOS_DIR="$PWD/sample-photos" npm run dev
```

## Requirements

| What | Why |
|---|---|
| **macOS** | HEIC photos are converted with macOS's built-in `sips`, and the copy step uses APFS clones. The server self-check also relies on macOS. |
| **Node.js 20+** | Runs Vite and the local API. Check with `node -v`. |
| **Chrome or Edge** (recent) | Eye runs on the GPU through **WebGPU**. Other browsers fall back to WebAssembly, which is slower. |
| **Internet, first run only** | Downloads npm packages, the SFace model (~37 MB, from Hugging Face) and the Eye model (from Hugging Face, cached by the browser). After that, everything runs offline. |

## Using it

1. **Start it** with `PHOTOS_DIR` set to your trip folder (see [Quick start](#quick-start)). Subfolders are included, so an unzipped Google Photos or Google Drive export works as-is.
2. **Let it analyse.** Every photo goes through Eye, and every video is sampled at 3 frames. Speed is roughly 2–4 items per second on an M-series Mac: about 15–25 minutes for 3,000 files. Progress is saved as it goes, so you can close the tab and continue later.
3. **Name your friends.** Open **Friends**. Each card is one person as the app sees them, biggest first.
   - Type a name and press Enter.
   - Give two cards **the same name** to join them. One friend often shows up as 2–3 cards, for example with and without sunglasses.
   - Leave strangers blank.
   - Click a face to see that card's photos.
   - You can start naming while analysis is still running.
4. **Press Copy into folders.** It shows how many files go where and asks before copying anything.

**Browsing like a photo library:**
- Every view is a gallery grouped by day, oldest first. The slider at the top right sets the photo size.
- Click a photo or video to open it full screen. Use ← → to move between items, `I` for details and `Esc` to close.
- The folder button on a tile (shown on hover), or **Show in Finder** in the viewer, selects the original file in Finder.
- Drag a tile, or the photo in the viewer, onto Finder or another app to drop the **original file at full size**. HEIC stays HEIC. This needs Chrome or Edge; apps that don't accept dragged files from the browser won't take the drop.

## Where the photos go

Copies go to `PHOTOS_DIR/_sorted/`:

| Folder | What goes in it |
|---|---|
| `<Friend name>/` | Every photo or video that friend is in. A group shot goes into **each** friend's folder. |
| `Places & nature/` | No recognisable face: scenery, food, buildings. Photos where friends are tiny, turned away or in sunglasses land here too. |
| `Other people/` | Faces, but none of them a named friend. |
| `Screenshots & documents/` | Screenshots, receipts, documents, whiteboards. |
| `Could not read/` | Files the browser couldn't open, so nothing is silently dropped. |

**Safety:**
- **Originals are never moved, renamed or changed.**
- On an APFS drive (the macOS default) the copies are **clones**. They look like normal files but share storage with the originals, so they take almost no extra space. Finder's Get Info and `du` still show the full size; check the drive's free space instead.
- Pressing the button again skips files that are already there.
- If two different files would land on the same name in one folder, the second gets its source folder as a prefix.

The app also has the original repo's views for culling: **Blurry**, **Duplicates** (burst shots) and **Best shots**. These are for browsing only; they don't change what gets copied.

## Configuration

| Setting | Where | Default | What it does |
|---|---|---|---|
| `PHOTOS_DIR` | environment variable | none (required) | The folder to sort. |
| `--port` | `npm run dev -- --port 5180` | `5173` | Dev server port. The server listens on localhost only. |
| `?lanes=N` | page URL | `6` | How many items are analysed at once. |
| `?backend=wasm` or `?backend=webgpu` | page URL | auto | Forces Eye's backend. |

Tuning constants in code:
- `MIN_FACE_PX`, `MAX_YAW` and the grouping `threshold` (default `0.42`) are in [`src/faces.js`](src/faces.js).
- `VIDEO_POINTS` and `MAX_SIDE` are in [`src/main.js`](src/main.js).
- Raising `threshold` splits people into more cards. Lowering it risks merging two friends into one.

## How it works

```
PHOTOS_DIR ──► server.js (Vite middleware, /api)
                 • lists photos + videos
                 • HEIC → JPEG via sips (cached)
                 • serves videos with byte ranges
                         │
                         ▼
Browser (src/main.js) — 6 parallel lanes
  photo ─► decode at 1024 px ─┐
  video ─► 3 frames ──────────┤
                              ▼
               Eye (LiteRT.js, WebGPU)
               kind · blur · scores · faces + 5 landmarks
                              │
                              ▼
               src/faces.js
               align each face to 112×112 ─► SFace (onnxruntime-web)
               ─► 128-number fingerprint ─► group matching faces into people
                              │
                              ▼
               Friends view: you name groups ─► "Copy into folders"
                              │
                              ▼
               server.js copies originals into _sorted/<group>/ (APFS clones)
```

- **Face recognition:**
  - Eye detects faces and their landmarks (eyes, nose tip, mouth corners).
  - Each face is rotated and scaled so those points land where OpenCV's **SFace** model expects them.
  - SFace returns a 128-number embedding. Two faces of the same person point in nearly the same direction.
  - Faces are grouped greedily, best faces first, by cosine similarity to each group's average.
  - Faces under 36 px, turned more than 55° away, or scored by Eye as not real (statues, paintings, screens) are skipped.
- **Names survive regrouping.** Names are stored per face (`<file path>#<face index>`), not per card. Groups are recomputed on every load, and each group takes the most common name among its faces.
- **Videos:** frames are taken at 15%, 50% and 85% of the video. All faces from all 3 frames count, and the frame with the most faces becomes the thumbnail.

## Project layout

| Path | Purpose |
|---|---|
| [`server.js`](server.js) | Local API mounted on the Vite dev server: listing, media, HEIC conversion, saved state, copying. Every path is checked to stay inside `PHOTOS_DIR`. |
| [`src/main.js`](src/main.js) | The app: model loading, analysis pipeline, video frames, categories, Friends view, saving, export. |
| [`src/faces.js`](src/faces.js) | Face alignment, SFace embeddings and grouping (pure functions apart from the model). |
| [`src/style.css`](src/style.css) | Dark theme (from the original repo) plus the Friends styles. |
| [`index.html`](index.html) | Page layout. |
| [`vite.config.js`](vite.config.js) | Adds the API plugin when `PHOTOS_DIR` is set, keeps the Eye and ONNX SDKs out of pre-bundling, and sets the COOP/COEP headers for threaded WebAssembly. |
| [`scripts/get-model.js`](scripts/get-model.js) | Downloads the SFace model and checks its SHA-256. |
| [`scripts/copy-litert.js`](scripts/copy-litert.js) | Copies the LiteRT.js and ONNX Runtime WebAssembly files into `public/` before `dev`. |
| [`faces.test.mjs`](faces.test.mjs), [`server.test.mjs`](server.test.mjs) | Self-checks: `npm test`. |
| [`sample-photos/`](sample-photos/) | 105 freely licensed photos from the original repo, for trying the app. |

## Local API

All routes live under `/api` on the dev server and only work while `PHOTOS_DIR` is set.

| Method | Route | Does |
|---|---|---|
| `GET` | `/api/list` | `{ root, files: [{ p, size, video }] }`, sorted. Skips dot-files and `_sorted/`. |
| `GET` | `/api/media?p=<relative path>` | Serves the file, with `Range` support for video. HEIC comes back as cached JPEG. Add `&thumb` for a 480 px JPEG thumbnail, or `&raw` for the original bytes. |
| `POST` | `/api/reveal` | Body `{ p: "<relative path>" }`. Selects the file in Finder. |
| `GET` / `PUT` | `/api/state` | Reads or replaces the saved progress JSON. `PUT` rejects anything that isn't valid JSON (`400`), so a broken save never overwrites a good one. |
| `POST` | `/api/export` | Body `{ groups: { "<folder>": ["<relative path>", …] } }`. Starts copying in the background. |
| `GET` | `/api/export` | Copy progress: `{ running, done, total, copied, skipped, errors, out }`. |

A path that resolves outside `PHOTOS_DIR` gets `400`.

## Files the app writes

Everything is written inside `PHOTOS_DIR`:

| Path | Contents | Safe to delete? |
|---|---|---|
| `.sorter-cache/state.json` | Analyses, face embeddings, video thumbnails and **your friend names**. About 30 KB per photo. | Yes, but you lose the analysis and the names. |
| `.sorter-cache/heic/*.jpg` | HEIC photos converted for the browser, max 2048 px. | Yes; they're recreated on demand. |
| `.sorter-cache/thumbs/*.jpg` | Gallery thumbnails, max 480 px. | Yes; they're recreated on demand. |
| `_sorted/` | The copies, created when you press **Copy into folders**. | Yes. The originals are separate. |

Bump `STATE_VERSION` in `src/main.js` whenever the meaning of a saved analysis changes. Older results are then analysed again automatically, and names are kept.

## Development

```bash
npm test          # face maths + server self-checks (no browser needed)
npm run dev       # needs PHOTOS_DIR; Vite reloads the page on edits
```

- In dev, the browser console has `window.eye` (the loaded model) and `window.app.items` / `window.app.people()` for inspecting results.
- Analysis resumes from saved progress after every reload, so editing code mid-run loses at most the last ~100 items.
- `npm run dev` re-runs `scripts/copy-litert.js` and `scripts/get-model.js` each time. Both skip work that is already done.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Page says **"No photo folder"** | Start with `PHOTOS_DIR="/path" npm run dev`. Without it the API isn't mounted. |
| **"Could not load the models"** | First run needs internet (Hugging Face). Check the face model with `node scripts/get-model.js`. |
| Pill shows **WebAssembly (CPU)** and it's slow | Use a recent Chrome or Edge. Check that `chrome://gpu` shows WebGPU enabled. |
| HEIC files show as **unreadable** | `sips` is macOS-only. On other systems, convert HEIC to JPEG first. |
| A video is **unreadable** | The browser can't decode that codec. It's copied into `Could not read/`. |
| One friend appears as **several cards** | Expected. Give the cards the same name and they're joined. |
| Two friends in **one card** | Raise `threshold` in `src/faces.js` (try `0.48`) and reload. Grouping is recomputed on load, so nothing needs re-analysing. |

## Setup for AI agents

[AGENTS.md](AGENTS.md) is a step-by-step setup for coding agents (Claude Code, Codex, Cursor and others). Every step comes with a command and its expected output, plus rules that keep a user's photos safe. Point your agent at it:

> Set up this repo by following AGENTS.md.

## Credits

- **[Eye Photo Sorter](https://github.com/andrisgauracs/eye-photo-sorter)** by **[Andris Gauračs](https://github.com/andrisgauracs)** is the base this app is built from. It provides the page design, dark theme, performance panel, the parallel photo pipeline running Eye in the browser, the blurry/duplicates/best-shots views and the sample photo set. Thank you, Andris.
- **[Eye](https://desertant.com/models/eye/)** by **[Desert Ant Labs](https://desertant.com/)** 🐜: the on-device photo model, used under the Desert Ant Labs Source-Available License. It's free below 100,000 monthly active devices per platform. The SDK sends anonymous usage telemetry to Desert Ant's license server; photos never leave your machine.
- **[SFace](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface)** by OpenCV (Apache-2.0): face recognition.
- **[ONNX Runtime Web](https://onnxruntime.ai/)** (MIT) and **[LiteRT.js](https://ai.google.dev/edge/litert/web)** (Apache-2.0): in-browser inference.
- **Sample photos** come from Wikimedia Commons and StockSnap: 91 are CC0, 8 public domain and 6 CC BY. Full credits are in [`sample-photos-CREDITS.md`](sample-photos-CREDITS.md). The CC BY photos:
  - `coffee-kitchen.jpg`: Shixart1985, CC BY 2.0
  - `receipt-pay-the-bill.jpg`: Benreis, CC BY 3.0
  - `receipt-restaurant-02.jpg`: Chainwit., CC BY 4.0
  - `doc-telegram-form.jpg`: EnglishEnigma1, CC BY 4.0
  - `doc-field-notebook.jpg`: Sherwin Carlquist, CC BY 4.0
  - `screenshot-gnome-desktop.png`: The GNOME Project and Nyarch Linux developers, CC BY 4.0

## License

The Trip Sorter code is released under the [MIT License](LICENSE).

That license covers the additions and changes in this repository by Manas Singh. Work by others keeps its own terms:
- The original Eye Photo Sorter code by Andris Gauračs was published without a license file and remains © its author.
- Eye and the Desert Ant SDK follow Desert Ant Labs' license.
- The SFace model is Apache-2.0.
- The sample photos carry the licenses listed above.

The full notices are in [NOTICE](NOTICE).
