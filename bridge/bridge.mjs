/* Pocket Radar Smart Coach native BLE bridge (Windows laptop).
 *
 * Why native: Web Bluetooth only exposed GAP 0x1800 + Device Info 0x180a
 * for SC-126 (2026-12-16) — the custom service is hidden from the browser.
 * This bridge uses the OS Bluetooth stack via SimpleJSBLE (prebuilt WinRT
 * addon, no build tools / no Zadig / no admin) and speaks the real
 * Smart Coach protocol reverse-engineered 2026-12-16 from the official
 * Pocket Radar Android app v2.6.2 (see protocol.mjs):
 *   advertisement manufacturer data (company 0xCDAB) carries the 9-byte
 *   pairing password; subscribe only fff1, write password to fff2, run
 *   the 3-step challenge -> AES session key, then encrypted commands +
 *   1s keepalive. Without the password the radar drops the link in ~1s,
 *   which is exactly what the first bridge version did.
 * Decrypted packets go to the Cage Session page over ws://127.0.0.1:8765
 * as JSON {ts, uuid, hex, mph?, basis?}; raw encrypted hex is logged.
 *
 * Run:  node bridge.mjs            (or double-click start-bridge.bat)
 *       node bridge.mjs --mock     (fake packets, no Bluetooth — page test)
 * Env:  RADAR_NAME=SC-126  PORT=8765
 */
import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { packetMessage, hex } from "./parser.mjs";
import {
  SERVICE_UUID, NOTIFY_UUID, WRITE_UUID, COMPANY_ID, CMD,
  SmartCoachSession, parseManufacturerData,
} from "./protocol.mjs";

const PORT = Number(process.env.PORT || 8765);
const NAME_RE = process.env.RADAR_NAME
  ? new RegExp(process.env.RADAR_NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
  : /^(SC-|WL SC|pocket|smart ?coach)/i;
const MOCK = process.argv.includes("--mock");
const here = dirname(fileURLToPath(import.meta.url));
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const logFile = join(here, `packets-${stamp}.log`);
const logStream = createWriteStream(logFile, { flags: "a" });

const clients = new Set();
function broadcast(msg) {
  const s = JSON.stringify(msg);
  for (const ws of clients) if (ws.readyState === 1) ws.send(s);
}
function log(line, msg) {
  const full = `${new Date().toISOString()} ${line}`;
  console.log(full);
  logStream.write(full + "\n");
  if (msg) broadcast(msg);
}
function status(state, detail) {
  log(`[status] ${state}${detail ? " — " + detail : ""}`,
      { type: "status", ts: Date.now(), state, detail: detail || "" });
}

const wss = new WebSocketServer({ host: "127.0.0.1", port: PORT });
wss.on("connection", (ws) => {
  clients.add(ws);
  ws.send(JSON.stringify({ type: "status", ts: Date.now(), state: "bridge-up",
    detail: `bridge on ws://127.0.0.1:${PORT}` }));
  ws.on("close", () => clients.delete(ws));
  ws.on("error", () => clients.delete(ws));
});
wss.on("listening", () =>
  log(`[ws] listening ws://127.0.0.1:${PORT} — open the Cage Session page, Advanced drawer shows bridge status`));
wss.on("error", (e) => {
  console.error(`[ws] FAILED on port ${PORT}: ${e.message} (another bridge already running?)`);
  process.exit(1);
});
log(`[log] packet log file: ${logFile}`);

function onDecryptedPacket(bytes, extra = {}) {
  const msg = packetMessage(SERVICE_UUID, NOTIFY_UUID, bytes, Date.now(), extra);
  log(`[packet] decrypted hex=${msg.hex}` +
      (msg.mph ? `  -> ${msg.mph} mph (${msg.basis}, measured)` : ""), msg);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runMock() {
  status("mock", "fake packets every 8s — no Bluetooth");
  const speeds = [91, 96, 102, 88];
  let i = 0;
  setInterval(() => {
    const mph = speeds[i++ % speeds.length];
    // Decrypted-format Smart Coach speed packet: [2]=1,[3]=0,mph=byte13.
    const b = Buffer.alloc(16); b[2] = 1; b[13] = mph;
    onDecryptedPacket(b, { mock: true });
  }, 8000);
}

async function runBle() {
  let Adapter, Logging;
  try {
    ({ Adapter, Logging } = await import("simplejsble"));
    if (Logging) Logging.level = "warn";
  } catch (e) {
    console.error("[ble] simplejsble failed to load:", e.message);
    console.error("Run: npm install   (Node 22+ required)");
    process.exit(1);
  }
  const adapters = await Adapter.getAdapters();
  if (!adapters.length) {
    console.error("[ble] No Bluetooth adapter found. Is Bluetooth on?");
    process.exit(1);
  }
  const adapter = adapters[0];
  log(`[ble] adapter: ${adapter.identifier ? adapter.identifier() : "default"}`);

  for (;;) { // scan -> connect -> handshake -> keepalive -> disconnect -> repeat
    status("scanning", "looking for SC-126 (turn the Smart Coach on, close the phone app)");
    const seen = new Map(); // address -> last logged flag
    const found = new Promise((resolve) => {
      const onFound = (p) => {
        const name = p.identifier() || "";
        let mfr = null;
        try {
          const md = p.manufacturerData();
          if (md && md.has(COMPANY_ID)) mfr = parseManufacturerData(md.get(COMPANY_ID));
        } catch (e) { /* manufacturer data optional in scan */ }
        const tag = mfr ? `mfr flag=${mfr.flag} pwd=${mfr.password.length}B` : "no mfr data";
        if (seen.get(p.address()) !== tag) {
          seen.set(p.address(), tag);
          log(`[scan] ${name || "(no name)"}  ${p.address()}  rssi=${p.rssi()}  ${tag}`);
        }
        // Match by name, or by Pocket Radar manufacturer data on an
        // SC-/MM-/PR- name (app scan rule, l1.java). Password required.
        if (NAME_RE.test(name) && mfr) { cleanup(); resolve({ p, mfr }); }
        else if (NAME_RE.test(name) && !mfr && seen.size > 0) {
          // Keep scanning: a later advertisement may carry mfr data.
          // (Connecting without the password = 1s disconnect loop.)
        }
      };
      const cleanup = () => { adapter.off("scanFound", onFound); adapter.off("scanUpdated", onFound); };
      adapter.on("scanFound", onFound);
      adapter.on("scanUpdated", onFound);
    });
    await adapter.scanStart();
    const { p: peripheral, mfr } = await found;
    await adapter.scanStop().catch(() => {});
    const name = peripheral.identifier();
    status("connecting", `${name} ${peripheral.address()} (mfr flag=${mfr.flag})`);

    const disconnected = new Promise((r) => peripheral.once("disconnected", r));
    let keepalive = null;
    try {
      await peripheral.connect();
    } catch (e) {
      status("connect-failed", e.message);
      await sleep(3000);
      continue;
    }
    const connectedAt = Date.now();
    const services = peripheral.services();
    const svcList = services.map((s) => ({
      uuid: s.uuid,
      characteristics: s.characteristics.map((c) => ({
        uuid: c.uuid, capabilities: [...c.capabilities],
      })),
    }));
    log(`[gatt] ${name} connected — ${services.length} services:`);
    for (const s of svcList) {
      log(`[gatt]  service ${s.uuid}`);
      for (const c of s.characteristics)
        log(`[gatt]    char ${c.uuid} [${c.capabilities.join(",")}]`);
    }
    broadcast({ type: "services", ts: Date.now(), device: name, services: svcList });

    const hasLegacy = svcList.some((s) => s.uuid.toLowerCase() === SERVICE_UUID);
    if (!hasLegacy) {
      status("no-legacy-service", `${name} has no ${SERVICE_UUID} — not an SR1100 legacy radar?`);
      try { await peripheral.disconnect(); } catch (e) {}
      await sleep(3000);
      continue;
    }

    const session = new SmartCoachSession(mfr.password);
    // FIFO write queue, like the app: await each writeRequest.
    let writeChain = Promise.resolve();
    const enqueueWrite = (bytes, label) => {
      writeChain = writeChain.then(async () => {
        await peripheral.writeRequest(SERVICE_UUID, WRITE_UUID, bytes);
        // Never log the pairing password bytes (label "password").
        log(label === "password"
          ? `[write] password hex=<redacted ${bytes.length}B>`
          : `[write] ${label} hex=${hex(bytes)}`);
      }).catch((e) => log(`[write] FAIL ${label}: ${e.message}`));
      return writeChain;
    };

    let authAt = 0, lastStartAt = 0, lastStatusKey = "";
    const onNotify = (value) => {
      const raw = Buffer.from(value);
      log(`[notify] raw hex=${hex(raw)} state=${session.state}`);
      const { writes, events } = session.feed(raw);
      for (const w of writes) enqueueWrite(w.bytes, w.label);
      for (const ev of events) {
        if (ev.kind === "authenticated") {
          authAt = Date.now();
          status("authenticated",
            `${name} — session key OK. Starting measuring (mph). Take a swing.`);
          // App post-auth: v0, u0; then we set mph + start measuring.
          enqueueWrite(session.encryptCmd(CMD.postAuth1), "postAuth1");
          enqueueWrite(session.encryptCmd(CMD.postAuth2), "postAuth2");
          enqueueWrite(session.encryptCmd(CMD.unitsMph), "unitsMph");
          lastStartAt = Date.now();
          enqueueWrite(session.encryptCmd(CMD.startMeasuring), "startMeasuring");
          keepalive = setInterval(() => {
            enqueueWrite(session.encryptCmd(CMD.keepalive), "keepalive");
          }, 1000);
        } else if (ev.kind === "wrong-password") {
          status("wrong-password",
            "radar rejected the advertisement password — is the phone app paired to it? Force-stop the app, power-cycle the radar");
        } else if (ev.kind === "auth-failed") {
          status("auth-failed", "ReturnKey magic check failed — challenge/key mismatch");
        } else if (ev.kind === "handshake") {
          log(`[handshake] step ${ev.step} ok`);
        } else if (ev.decrypted) {
          if (ev.kind === "speed") onDecryptedPacket(ev.decrypted);
          else log(`[event] ${ev.kind} ${JSON.stringify({ ...ev, decrypted: undefined })}` +
                   ` decrypted=${hex(ev.decrypted)}`);
          if (ev.kind === "status") {
            const key = `${ev.measuring}|${ev.unit}|${ev.battery}|${ev.usb}`;
            if (key !== lastStatusKey) {
              lastStatusKey = key;
              status("radar-status",
                `measuring=${ev.measuring} unit=${ev.unit === 1 ? "kph" : "mph"} battery=${ev.battery} usb=${ev.usb}`);
            }
            // Radar reported measuring=false after our start command on
            // 2026-12-16 live test; re-issue start (app o0) every 5s
            // until it reports measuring=true. Harmless if already on.
            if (ev.measuring === false && Date.now() - lastStartAt > 5000) {
              lastStartAt = Date.now();
              enqueueWrite(session.encryptCmd(CMD.startMeasuring), "startMeasuring-retry");
            }
          }
        } else {
          log(`[event] ${JSON.stringify(ev)}`);
        }
      }
    };

    try {
      // App subscribes ONLY fff1, then writes the password (f1.java).
      await peripheral.notify(SERVICE_UUID, NOTIFY_UUID, onNotify);
      log(`[gatt] subscribed notify ${NOTIFY_UUID} only (app behavior)`);
      for (const w of session.initialWrites()) enqueueWrite(w.bytes, w.label);
      status("handshake", `${name} — password sent, waiting for challenge`);
    } catch (e) {
      status("setup-failed", e.message);
    }

    await disconnected;
    if (keepalive) clearInterval(keepalive);
    const heldS = ((Date.now() - connectedAt) / 1000).toFixed(1);
    status("disconnected",
      `${name} dropped after ${heldS}s${authAt ? " (was authenticated)" : " (never authenticated)"} — rescanning in 3s`);
    await sleep(3000);
  }
}

(MOCK ? runMock() : runBle()).catch((e) => {
  console.error("[bridge] fatal:", e);
  process.exit(1);
});
