/* Pocket Radar Smart Coach native BLE bridge (Windows laptop).
 *
 * Why native: Web Bluetooth only exposed GAP 0x1800 + Device Info 0x180a
 * for SC-126 (2026-12-16) — the custom speed service (likely 128-bit UUID)
 * is hidden from the browser. This bridge uses the OS Bluetooth stack via
 * SimpleJSBLE (prebuilt WinRT addon, no build tools / no Zadig / no admin),
 * enumerates ALL services + characteristics, subscribes to every
 * notify/indicate characteristic, logs raw packets, and serves them to the
 * Cage Session page over ws://127.0.0.1:8765 as JSON {ts, uuid, hex, ...}.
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

function onPacket(serviceUuid, charUuid, bytes) {
  const msg = packetMessage(serviceUuid, charUuid, bytes);
  log(`[packet] svc=${serviceUuid} char=${charUuid} hex=${msg.hex}` +
      (msg.mph ? `  -> ${msg.mph} mph (${msg.basis}, measured)` : ""), msg);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runMock() {
  status("mock", "fake packets every 8s — no Bluetooth");
  const speeds = [91, 96, 102, 88];
  let i = 0;
  setInterval(() => {
    const mph = speeds[i++ % speeds.length];
    onPacket("mock-service", "mock-char", Buffer.from([mph]));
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

  for (;;) { // scan -> connect -> subscribe -> wait for disconnect -> repeat
    status("scanning", "looking for SC-126 (turn the Smart Coach on)");
    const seen = new Set();
    const found = new Promise((resolve) => {
      const onFound = (p) => {
        const name = p.identifier() || "";
        if (!seen.has(p.address())) {
          seen.add(p.address());
          log(`[scan] ${name || "(no name)"}  ${p.address()}  rssi=${p.rssi()}`);
        }
        if (NAME_RE.test(name)) { cleanup(); resolve(p); }
      };
      const cleanup = () => adapter.off("scanFound", onFound);
      adapter.on("scanFound", onFound);
    });
    await adapter.scanStart();
    const peripheral = await found;
    await adapter.scanStop().catch(() => {});
    const name = peripheral.identifier();
    status("connecting", `${name} ${peripheral.address()}`);

    const disconnected = new Promise((r) => peripheral.once("disconnected", r));
    try {
      await peripheral.connect();
    } catch (e) {
      status("connect-failed", e.message);
      await sleep(3000);
      continue;
    }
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

    let subs = 0;
    for (const s of services) {
      for (const c of s.characteristics) {
        const caps = c.capabilities;
        try {
          if (caps.includes("notify")) {
            await peripheral.notify(s.uuid, c.uuid, (v) => onPacket(s.uuid, c.uuid, v));
            subs++; log(`[gatt]  subscribed notify ${c.uuid}`);
          } else if (caps.includes("indicate")) {
            await peripheral.indicate(s.uuid, c.uuid, (v) => onPacket(s.uuid, c.uuid, v));
            subs++; log(`[gatt]  subscribed indicate ${c.uuid}`);
          }
        } catch (e) {
          log(`[gatt]  subscribe FAIL ${c.uuid}: ${e.message}`);
        }
        if (caps.includes("read")) {
          try {
            const v = await peripheral.read(s.uuid, c.uuid);
            log(`[read] svc=${s.uuid} char=${c.uuid} hex=${hex(v)}` +
                ` ascii=${JSON.stringify(v.toString("utf8").replace(/[^\x20-\x7e]/g, "."))}`);
          } catch (e) {
            log(`[read] FAIL ${c.uuid}: ${e.message}`);
          }
        }
      }
    }
    status("connected",
      `${name} — ${services.length} services, ${subs} listening. Take a swing.`);
    await disconnected;
    status("disconnected", `${name} dropped — rescanning in 3s`);
    await sleep(3000);
  }
}

(MOCK ? runMock() : runBle()).catch((e) => {
  console.error("[bridge] fatal:", e);
  process.exit(1);
});
