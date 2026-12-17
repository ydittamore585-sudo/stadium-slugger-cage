import { spawn } from "node:child_process";
import { parsePacket, packetMessage, hex } from "./parser.mjs";
import { aesEncryptBlock, aesDecryptBlock, returnKey, passwordPacket,
         parseManufacturerData, parseDecrypted, SmartCoachSession, CMD }
  from "./protocol.mjs";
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


// --- Protocol (app v2.6.2 reverse engineering, protocol.mjs) ---
// AES-128 FIPS-197 vector: NativeCrypto encrypt/decrypt == AES-128-ECB.
const aesKey = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
const aesPlain = Buffer.from("00112233445566778899aabbccddeeff", "hex");
t("aes encrypt", aesEncryptBlock(aesPlain, aesKey).toString("hex"),
  "69c4e0d86a7b0430d8cdb78070b4c55a");
t("aes decrypt", aesDecryptBlock(Buffer.from("69c4e0d86a7b0430d8cdb78070b4c55a", "hex"), aesKey).toString("hex"),
  aesPlain.toString("hex"));
// ReturnKey zero-cipher vector from Unicorn emulation of libprlib.so.
const rk0 = returnKey(Buffer.alloc(24));
t("returnKey zero ok", rk0.ok, false);
t("returnKey zero key", rk0.key.toString("hex"), "dd466762b52b01686d95f104e7c4bc6e");
// Password packet + manufacturer data.
t("password packet", hex(passwordPacket(Buffer.from([1,2,3,4,5,6,7,8,9]))),
  "00 00 25 00 00 01 02 03 04 05 06 07 08 09 00 00");
const mfr = parseManufacturerData(Buffer.from([1,1,2,3,4,5,6,7,8,9]));
t("mfr available", mfr.available, true);
t("mfr password", [...mfr.password], [1,2,3,4,5,6,7,8,9]);
t("mfr with company prefix",
  parseManufacturerData(Buffer.from([0xab,0xcd,1,1,2,3,4,5,6,7,8,9])).available, true);
t("mfr short", parseManufacturerData(Buffer.from([1,2])), null);
// Decrypted packet parsing: speed only type1/0 byte13; raw 16B never mph.
const speedPkt = Buffer.alloc(16); speedPkt[2] = 1; speedPkt[13] = 102;
t("parseDecrypted speed", parseDecrypted(speedPkt),
  { kind: "speed", mph: 102, basis: "smartcoach-type1-byte13" });
t("parsePacket decrypted speed", parsePacket(speedPkt),
  { mph: 102, basis: "smartcoach-type1-byte13" });
const rawEnc = Buffer.from("69c4e0d86a7b0430d8cdb78070b4c55a", "hex");
t("parsePacket raw encrypted 16B no mph", parsePacket(rawEnc), null);
const statusPkt = Buffer.alloc(16);
statusPkt[2] = 3; statusPkt[10] = 80; statusPkt[11] = 1; statusPkt[12] = 0; statusPkt[13] = 1;
t("parseDecrypted status", parseDecrypted(statusPkt),
  { kind: "status", measuring: true, unit: 0, battery: 80, usb: 1 });
// Full session handshake with a synthetic radar: build a challenge whose
// ReturnKey succeeds by inverting? Instead use session with a challenge
// generated from a known session key via the inverse construction is
// complex; test state transitions + wrong-password + auth-failed paths,
// and the authenticated decrypt path with an injected key.
{
  const sess = new SmartCoachSession(Buffer.from([1,2,3,4,5,6,7,8,9]));
  t("session initial write label", sess.initialWrites()[0].label, "password");
  const reply = (sub, fill) => { const b = Buffer.alloc(16); b[2] = 7; b[3] = sub;
    for (let i = 0; i < 8; i++) b[6+i] = fill + i; return b; };
  let r = sess.feed(reply(0, 0x10));
  t("handshake step1 write", r.writes[0].bytes.equals(CMD.handshake1), true);
  r = sess.feed(reply(1, 0x20));
  t("handshake step2 write", r.writes[0].bytes.equals(CMD.handshake2), true);
  r = sess.feed(reply(2, 0x30));
  t("handshake bogus challenge auth-failed", r.events[0].kind, "auth-failed");
  const sess2 = new SmartCoachSession(Buffer.alloc(9));
  const wp = Buffer.alloc(16); wp[2] = 12;
  t("wrong password event", sess2.feed(wp).events[0].kind, "wrong-password");
  // Authenticated path: inject key, feed encrypted speed packet.
  const sess3 = new SmartCoachSession(Buffer.alloc(9));
  sess3.state = 3; sess3.sessionKey = aesKey;
  const enc = aesEncryptBlock(speedPkt, aesKey);
  const ev = sess3.feed(enc).events[0];
  t("session decrypt speed mph", ev.mph, 102);
  t("session encryptCmd roundtrip",
    aesDecryptBlock(sess3.encryptCmd(CMD.startMeasuring), aesKey).equals(CMD.startMeasuring), true);
}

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
  t("mock ws packet basis", pkt.basis, "smartcoach-type1-byte13");
  t("mock ws status first", msgs[0].type, "status");
} catch (e) {
  console.log("FAIL ws round-trip " + e.message); fail++;
} finally {
  child.kill();
}
console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
