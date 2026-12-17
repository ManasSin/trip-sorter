# AGENTS.md: setting up Trip Sorter in one pass

This file is for AI coding agents (Claude Code, Codex, Cursor, Copilot and others). Follow the steps in order. Each step gives a command and what success looks like. Don't skip a check: if one fails, use the fix listed with it before moving on.

Human-facing docs are in [README.md](README.md).

## What this repo is

A local web app that sorts a folder of trip photos and videos by friend:
- A Vite dev server with a small API plugin ([`server.js`](server.js)) reads the folder named by `PHOTOS_DIR`.
- The browser runs Desert Ant Labs' **Eye** model (photo analysis and face landmarks) and OpenCV's **SFace** model (face fingerprints) on-device.
- The user names the face groups.
- One button copies the originals into `PHOTOS_DIR/_sorted/<group>/`.

It's based on [Eye Photo Sorter by Andris Gauračs](https://github.com/andrisgauracs/eye-photo-sorter).

## Hard rules: the user's photos

1. **Never move, rename, edit or delete anything inside the user's photo folder.** The app only ever adds `.sorter-cache/` and `_sorted/` there. Don't delete those either unless the user asks.
2. **Never press "Copy into folders" or call `POST /api/export` on the user's real folder yourself.** The user does that after naming friends. To test copying, run `npm test` (it uses a throwaway temp folder) or point `PHOTOS_DIR` at `sample-photos/`.
3. **Never commit** `public/models/`, `public/ort/`, `public/litert/`, `node_modules/`, `.sorter-cache/` or `_sorted/`. They're already in `.gitignore`. `state.json` contains the user's friend names.
4. Don't expose the dev server beyond localhost. Don't add `--host`.
5. Don't upload photos, thumbnails or `state.json` anywhere: no external APIs, no image hosts.

## Step 1: check the machine

```bash
uname -s            # expect: Darwin   (macOS is required: HEIC uses `sips`, copies use APFS clones)
node -v             # expect: v20 or newer
command -v sips     # expect: /usr/bin/sips
```

- If not macOS, stop and tell the user: HEIC conversion and `npm test` need macOS.
- If Node is older than 20, ask the user to upgrade (for example `brew install node`). Don't install it without asking.

## Step 2: install, fetch the model, run the self-checks

From the repo root:

```bash
npm run setup
```

This runs `npm install`, then `node scripts/get-model.js` (downloads SFace, ~37 MB, and verifies its SHA-256), then `npm test`.

Expect the output to end with:

```
faces.test.mjs: all checks passed
server.test.mjs: all checks passed
```

and the model to be in place:

```bash
ls -l public/models/sface.onnx   # ~37 MB
```

| If you see | Do |
|---|---|
| `Checksum mismatch` | The download was corrupted or the file upstream changed. Retry once. If it repeats, stop and report the two hashes to the user. Don't edit the expected hash to make it pass. |
| `Download failed: HTTP …` | No internet or Hugging Face is down. Report it; there's no offline fallback. |
| `npm install` errors | Report the first error line. Don't delete `package-lock.json`. |
| `server.test.mjs` fails on `sips` | You're not on macOS (see step 1). |

## Step 3: start the app

Ask the user which folder to sort, unless they already said. Then:

```bash
PHOTOS_DIR="/absolute/path/to/photos" npm run dev
```

Run it as a background or long-running process: it doesn't exit. `predev` copies the WebAssembly runtimes into `public/` and re-checks the model each start.

Expect Vite to print `Local: http://localhost:5173/`.

To try the app without the user's photos, use `PHOTOS_DIR="$PWD/sample-photos" npm run dev`.

## Step 4: verify the server

In another shell:

```bash
curl -s http://localhost:5173/api/list | head -c 300     # expect JSON: {"root":"…","files":[{"p":"…","size":…,"video":false},…
curl -s -o /dev/null -w "%{http_code}\n" "http://localhost:5173/api/media?p=../../etc/hosts"   # expect: 400
```

- If `/api/list` returns HTML instead of JSON, `PHOTOS_DIR` wasn't set when the server started. Restart it with the variable.

## Step 5: verify in a browser (if you have one)

Open `http://localhost:5173` in Chrome or Edge. Within ~30 s:
- The header pill reads **WebGPU**. **WebAssembly (CPU)** also works, just slower.
- The model pill reads **model ready in …s**.
- The **Photos** counter starts rising.

In the console, `window.app.items.filter(i => i.error).length` should stay `0`. Let a few dozen items finish, then the **Friends** tab shows face cards.

If you can't open a browser, tell the user to open the URL. Steps 1–4 already prove the setup.

## Done: report to the user

Tell them:
1. The URL (`http://localhost:5173`) and the folder being sorted.
2. That analysis is running and saves progress to `PHOTOS_DIR/.sorter-cache/`. Closing the tab is safe.
3. What they do next: open **Friends**, name each card (give two cards the same name to join them), then press **Copy into folders**. Copies go to `PHOTOS_DIR/_sorted/`; originals are untouched.

## Working on the code

| Task | Where |
|---|---|
| Face filters and grouping strictness | [`src/faces.js`](src/faces.js): `MIN_FACE_PX`, `MAX_YAW`, `clusterFaces(…, threshold = 0.42)` |
| Which folder an item goes to | [`src/main.js`](src/main.js): `groupsOf()` |
| Video frame sampling | `src/main.js`: `VIDEO_POINTS`, `videoFrames()` |
| API routes, path checks, copying | [`server.js`](server.js) |
| Saved-progress format | `src/main.js`: `save()` / `start()`. Bump `STATE_VERSION` when a saved analysis changes meaning; names are kept. |

Conventions:
- Plain ES modules, no TypeScript, no framework. Keep it that way.
- Keep originals read-only: copies go through `cloneFile()` (`cp -c`, an APFS clone). Don't switch back to Node's `COPYFILE_FICLONE`: on macOS it silently makes full copies.
- Every path coming from the browser must go through `inside()` in `server.js`.
- Run `npm test` after any change to `src/faces.js` or `server.js`. Add a check to the matching `*.test.mjs` for new logic.
- In dev, inspect results from the browser console with `window.app.items` and `window.app.people()`.
