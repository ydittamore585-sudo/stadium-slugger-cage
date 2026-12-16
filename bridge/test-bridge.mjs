import { spawn } from "node:child_process";
import { parsePacket, packetMessage, hex } from "./parser.mjs";
import { createRequire } from "node:module";
const { parseBridgeMessage, hexToBytes } =
  createRequire(import.meta.url)("../session/radar.js");

let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log((ok ? "PASS" : "FAIL") + " " + name + " got=" + JSON.stringify(got));
  ok ? pass++ : fail++;
};

// Parser (bridge copy)
t("ascii 91", parsePacket([...Buffer.from("91 mph\r\n")]), { mph: 91, basis: "ascii" });
t("uint8 102", parsePacket([102]), { mph: 102, basis: "uint8" });
t("implausible", parsePacket([200]), null);
t("ambiguous", parsePacket([50, 60, 70]), null);
t("hex", hex([0x5b, 0x00, 0xff]), "5b 00 ff");

// WS message shape: {ts, uuid, hex} + mph/basis only when literally encoded
const m1 = packetMessage("svc-1", "char-1", Buffer.from([91]), 1234);
t("packet msg", m1, { type: "packet", ts: 1234, service: "svc-1",
                      uuid: "char-1", hex: "5b", mph: 91, basis: "uint8" });
const m2 = packetMessage("svc-1", "char-1", Buffer.from([1, 2, 3]), 1234);
t("packet no mph", "mph" in m2, false);

// Page-side handling of bridge messages (re-parses hex, ignores wire mph)
t("hexToBytes", hexToBytes("5b 00 ff"), [91, 0, 255]);
t("hexToBytes bad", hexToBytes("zz"), null);
t("bridge packet", parseBridgeMessage(JSON.stringify(m1)),
  { kind: "packet", uuid: "char-1", raw: "5b", at: 1234, mph: 91, basis: "uint8" });
t("bridge packet lying mph ignored",
  parseBridgeMessage(JSON.stringify({ type: "packet", ts: 5, uuid: "c", hex: "01", mph: 99 })).mph,
  null);
t("bridge status kind",
  parseBridgeMessage(JSON.stringify({ type: "status", state: "scanning" })).kind, "status");
t("bridge garbage", parseBridgeMessage("not json"), null);

// Live WS round-trip against the bridge in --mock mode
const port = 18765;
const child = spawn(process.execPath, ["bridge.mjs", "--mock"], {
  cwd: new URL(".", import.meta.url).pathname,
  env: { ...process.env, PORT: String(port) },
  stdio: ["ignore", "pipe", "pipe"],
});
let out = "";
child.stdout.on("data", (d) => { out += d; });
child.stderr.on("data", (d) => { out += d; });
try {
  const { default: WebSocket } = await import("ws");
  const msgs = [];
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("ws timeout; bridge out:\n" + out)), 15000);
    const tryConnect = () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      ws.on("error", () => setTimeout(tryConnect, 300));
      ws.on("message", (d) => {
        msgs.push(JSON.parse(d.toString()));
        if (msgs.some((x) => x.type === "packet")) {
          clearTimeout(to); ws.close(); resolve();
        }
      });
    };
    tryConnect();
  });
  const pkt = msgs.find((x) => x.type === "packet");
  t("mock ws packet mph", pkt.mph, 91);
  t("mock ws packet hex", pkt.hex, "5b");
  t("mock ws status first", msgs[0].type, "status");
} catch (e) {
  console.log("FAIL ws round-trip " + e.message); fail++;
} finally {
  child.kill();
}
console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
