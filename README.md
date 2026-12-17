# Stadium Slugger — Cage Edition

**Tagline: "All you need is WiFi & a cage."**

Turn any batting cage into a HitTrax-class experience with hardware the customer
already owns: a smartphone on a tripod + any TV on the same WiFi. No sensors,
no $20,000 box.

This directory holds the **new** Cage Edition code. The Windows desktop app at
`~/workspace/stadium_slugger/` is untouched and ships as-is.

## Build order (user-approved)

1. **Camera calibration wizard** ← you are here (`calibration-wizard/`)
2. Phone/cast architecture spike (on-device tracking + TV receiver) — queued
3. Packaging, Field of Dreams park, pricing/licensing — queued

## What's here

| Path | What |
|---|---|
| `calibration-wizard/` | Working wizard prototype (runs in a phone browser) |
| `DESIGN.md` | Calibration math, profile format, step-2 handoff contract |

## Run the wizard prototype

No build step. No dependencies. Serve the folder over HTTP (getUserMedia requires
a secure context — `localhost` counts):

```bash
cd ~/workspace/stadium-slugger-cage/calibration-wizard
npx -y serve -l 8123
```

Then open `http://localhost:8123/` — on your phone, use your computer's LAN
address (e.g. `http://192.168.1.42:8123/`), same WiFi.

**No camera? No cage?** Use the **🧪 Demo cage** button on step 2. It renders a
synthetic cage from a virtual camera with known ground truth, so you can click
through the entire wizard — tap points, solve, height, verify — as a full
self-test of the math.

## Run the math self-test

```bash
cd ~/workspace/stadium-slugger-cage/calibration-wizard
node test-math.mjs   # 19 checks: synthetic-camera DLT recovery, fail-closed paths, profile round-trip
```

## Product contract (non-negotiable)

- **Fail-closed everywhere.** Thin evidence → "Insufficient evidence", never a guess.
- Every number stays labeled **"uncalibrated estimate"** until calibration is verified.
- **Lightweight:** the wizard is dependency-free vanilla JS (~50 KB total).
  The tracking stage must run MediaPipe-class lite models on-device, offline —
  WiFi is for casting, not tracking.
- No accuracy claims vs HitTrax/Rapsodo until side-by-side validation exists.

## Cage session with Smart Coach (live mph) — proven 2026-12-16

Radar → native BLE bridge (laptop) → cage page → shed TV, all verified live
(49/29/35/44/51/38/47 mph swings on page + TV).

Start a session:
1. Turn the Smart Coach on. Phone app must NOT be connected (force-stop it).
2. Bridge auto-starts at laptop logon (`SmartCoachBridge` scheduled task,
   `C:\Users\yditt\smart-coach-bridge\smart-coach-bridge\start-bridge.bat`).
   If it's not running, double-click that .bat. See `bridge/README.md`.
3. Open https://ydittamore585-sudo.github.io/stadium-slugger-cage/session/
   (use the fresh `?fresh=` link Snoop hands you after a deploy).
   Advanced drawer shows the `🌉 Bridge:` status line.
4. Advanced → 📺 Cast to TV for the shed TV. Swing — measured mph attaches
   to the swing on page and TV.
5. Clear button next to Swing Log: tap once ("Tap again to clear"), tap
   again — log, LAST EV/LA, and TV display all reset to 0.

Protocol summary: `bridge/protocol.mjs` (reverse-engineered 2026-12-16 from
Pocket Radar app v2.6.2 — advertisement password + AES-128 session, speed =
decrypted type-1 packet byte 13 mph). Web Bluetooth alone cannot do this.
