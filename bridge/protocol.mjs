/* Pocket Radar Smart Coach (SR1100 / SC-126) legacy BLE protocol.
 *
 * Reverse-engineered 2026-12-16 from the official Android app
 * com.pocketradar.android v2.6.2 (versionCode 179), classes5.dex
 * com.pocketradar.smartcoach.internal.* + native libprlib.so.
 * Personal interoperability with the owner's own radar.
 *
 * Wire summary (app code cited by class):
 *  - Advertisement manufacturer data, company 0xCDAB (52651):
 *    byte0 = 1 when available for pairing, bytes 1..9 = pairing password
 *    (internal/l1.java scan callback).
 *  - Service 6e0ffff0-19c8-039b-b046-b395e3a2a3b4
 *      fff1 notify (radar -> app), fff2 write (app -> radar)
 *    App subscribes ONLY fff1, then writes the password packet plain
 *    (internal/f1.java onDescriptorWrite):
 *      [0,0,37,0,0, P0..P8, 0,0]
 *    Without it the radar drops the link in ~1s (our 2026-12-16 bridge log).
 *  - Handshake replies on fff1 (plain): [2]=7,[3]=0/1/2, challenge bytes
 *    at [6..13] x3 = 24-byte cipher S. App answers q0/r0 plain, then
 *    NativeCrypto.ReturnKey(S,R): R = 16-byte AES session key, success
 *    iff a magic check passes. Then s0 encrypted with R, state D=3.
 *    Wrong password reply: [2]=12.
 *  - NativeCrypto encrypt/decrypt = AES-128-ECB single 16-byte block
 *    (verified vs FIPS-197 vector by emulating libprlib.so).
 *    ReturnKey = 6 rounds of AES-decrypt under a fixed key with byte-7
 *    XOR tweaks, swapping halves (see returnKey below; verified against
 *    Unicorn emulation of the native function on random inputs).
 *  - After auth (encrypted with R): v0 [0,0,28,0,...,13]=1, u0
 *    [0,0,46,2,5,0,0,0,1,0,0,27,119,64,0,0], keepalive l0 [0,0,1,0...]
 *    every 1s (internal/g1.java). Start measuring o0 [0,0,3,1,0...],
 *    stop p0 [0,0,3,2,0...], units mph m0 [0,0,7,1,...,13]=0 /
 *    kph n0 byte13=1 (internal/o2.java, e4.java, v3.java).
 *  - Inbound after auth: AES-decrypt with R, then (internal/f1.java):
 *      type [2]=1,[3]=0: speed, mph = byte13 unsigned (app multiplies
 *        by 1.609344 only to DISPLAY kph when unit state X==1, so the
 *        raw byte is mph)
 *      type 3,0: status — [13] measuring 1/2, [12] unit X, [10]/[11]
 *        battery/USB
 *      type 9: state/unit/battery updates; type 8: command responses;
 *      type 28/43: device id bytes [8..13]
 *  - No BLE bonding / createBond / MTU request in the app: the password
 *    + encrypted session above is the whole gate.
 */
import crypto from "node:crypto";

export const SERVICE_UUID = "6e0ffff0-19c8-039b-b046-b395e3a2a3b4";
export const NOTIFY_UUID = "6e0ffff1-19c8-039b-b046-b395e3a2a3b4";
export const WRITE_UUID = "6e0ffff2-19c8-039b-b046-b395e3a2a3b4";
export const COMPANY_ID = 0xcdab; // 52651

// Fixed key inside libprlib.so ReturnKey (.rodata @0x620).
const RETURN_KEY_FIXED = Buffer.from("808cee9e8a3a5788a2d761138ee79575", "hex");
// Magic: after the last round, block bytes 0..7 must equal this
// (native compares LE u64 0xcfb10381ca1fb9c5).
const RETURN_KEY_MAGIC = Buffer.from("c5b91fca8103b1cf", "hex");

export function aesEncryptBlock(block, key) {
  const c = crypto.createCipheriv("aes-128-ecb", key, null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(block), c.final()]);
}
export function aesDecryptBlock(block, key) {
  const d = crypto.createDecipheriv("aes-128-ecb", key, null);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(block), d.final()]);
}

/* NativeCrypto.ReturnKey(cipher24, plain16) -> 1 ok / 0 fail.
 * 6 iterations i=5..0; lo=C[0..7], mid=C[8..15], hi=C[16..23]:
 *   lo[7]^=2i+2; B=AESdec(lo|hi); savedHi=B[8..15]; lo=B[0..7];
 *   lo[7]^=2i|1; B=AESdec(lo|mid); lo=B[0..7]; mid=B[8..15]; hi=savedHi
 * plain = mid|savedHi; ok iff lo == magic. */
export function returnKey(cipher24) {
  if (!cipher24 || cipher24.length !== 24) return { ok: false, key: null };
  let lo = Buffer.from(cipher24.subarray(0, 8));
  let mid = Buffer.from(cipher24.subarray(8, 16));
  let hi = Buffer.from(cipher24.subarray(16, 24));
  let savedHi = null;
  for (let i = 5; i >= 0; i--) {
    lo[7] ^= 2 * i + 2;
    let block = aesDecryptBlock(Buffer.concat([lo, hi]), RETURN_KEY_FIXED);
    savedHi = Buffer.from(block.subarray(8, 16));
    lo = Buffer.from(block.subarray(0, 8));
    lo[7] ^= (i << 1) | 1;
    block = aesDecryptBlock(Buffer.concat([lo, mid]), RETURN_KEY_FIXED);
    lo = Buffer.from(block.subarray(0, 8));
    mid = Buffer.from(block.subarray(8, 16));
    hi = savedHi;
  }
  return { ok: lo.equals(RETURN_KEY_MAGIC), key: Buffer.concat([mid, savedHi]) };
}

const pkt = (...head) => {
  const b = Buffer.alloc(16);
  head.forEach((v, i) => { b[i] = v; });
  return b;
};
export const CMD = {
  keepalive: pkt(0, 0, 1, 0),                    // l0
  unitsMph: (() => { const b = pkt(0, 0, 7, 1); return b; })(), // m0, byte13=0
  unitsKph: (() => { const b = pkt(0, 0, 7, 1); b[13] = 1; return b; })(), // n0
  startMeasuring: pkt(0, 0, 3, 1),               // o0
  stopMeasuring: pkt(0, 0, 3, 2),                // p0
  handshake1: pkt(0, 0, 14, 5),                  // q0 plain
  handshake2: pkt(0, 0, 14, 6),                  // r0 plain
  handshake3: pkt(0, 0, 14, 7),                  // s0 encrypted
  postAuth1: (() => { const b = pkt(0, 0, 28, 0); b[13] = 1; return b; })(), // v0
  postAuth2: Buffer.from([0, 0, 46, 2, 5, 0, 0, 0, 1, 0, 0, 27, 119, 64, 0, 0]), // u0
};

export function passwordPacket(password9) {
  const b = pkt(0, 0, 37, 0, 0);
  Buffer.from(password9).copy(b, 5, 0, 9);
  return b;
}

/* Advertisement manufacturer data -> {available, password} or null.
 * Some stacks include the 2-byte company id in the buffer; strip it. */
export function parseManufacturerData(buf) {
  if (!buf) return null;
  let b = Buffer.from(buf);
  if (b.length >= 12 &&
      ((b[0] === 0xab && b[1] === 0xcd) || (b[0] === 0xcd && b[1] === 0xab)))
    b = b.subarray(2);
  if (b.length < 10) return null;
  return { available: b[0] === 1, flag: b[0], password: Buffer.from(b.subarray(1, 10)) };
}

/* Parse a decrypted post-auth packet exactly as f1.java does.
 * Returns {kind, ...}; mph only for type 1/0, raw byte13 (mph). */
export function parseDecrypted(bytes) {
  if (!bytes || bytes.length < 14) return { kind: "short" };
  const type = bytes[2], sub = bytes[3];
  if (type === 1 && sub === 0)
    return { kind: "speed", mph: bytes[13] & 0xff, basis: "smartcoach-type1-byte13" };
  if (type === 3 && sub === 0)
    return { kind: "status", measuring: bytes[13] === 1 ? true : bytes[13] === 2 ? false : null,
             unit: bytes[12], battery: bytes[10], usb: bytes[11] };
  if (type === 9) return { kind: "state9", a: bytes[12], b: bytes[13] };
  if (type === 8) return { kind: "cmd-response", sub, a: bytes[12], b: bytes[13] };
  if (type === 28 || type === 43)
    return { kind: "device-id", id: Array.from(bytes.subarray(8, 14)).join(":") };
  return { kind: "unknown", type, sub };
}

/* Session state machine mirroring f1.java D=0..3.
 * feed(bytes) -> {writes:[{bytes,encrypted,label}], events:[...]}
 * Caller performs writes FIFO (await each writeRequest), like the app's
 * write queue. After auth, caller sends postAuth1/2, units, start, and
 * keepalive every 1s — all encrypted via encryptCmd(). */
export class SmartCoachSession {
  constructor(password9) {
    this.password = password9;
    this.state = 0;               // D
    this.challenge = Buffer.alloc(24); // S
    this.sessionKey = null;       // R
    this.unit = null;             // X: 0=mph display, 1=kph display
    this.measuring = null;
  }
  get authenticated() { return this.state === 3 && !!this.sessionKey; }
  encryptCmd(plain16) { return aesEncryptBlock(plain16, this.sessionKey); }
  initialWrites() {
    return [{ bytes: passwordPacket(this.password), encrypted: false, label: "password" }];
  }
  feed(raw) {
    const bytes = Buffer.from(raw);
    const writes = [], events = [];
    if (bytes.length < 14) { events.push({ kind: "short", len: bytes.length }); return { writes, events }; }
    if (this.state === 0) {
      if (bytes[2] === 12) { events.push({ kind: "wrong-password" }); return { writes, events }; }
      if (bytes[2] === 7 && bytes[3] === 0) {
        bytes.copy(this.challenge, 0, 6, 14);
        writes.push({ bytes: CMD.handshake1, encrypted: false, label: "handshake1" });
        this.state = 1;
        events.push({ kind: "handshake", step: 1 });
      } else events.push({ kind: "unexpected", state: 0, type: bytes[2], sub: bytes[3] });
      return { writes, events };
    }
    if (this.state === 1) {
      if (bytes[2] === 7 && bytes[3] === 1) {
        bytes.copy(this.challenge, 8, 6, 14);
        writes.push({ bytes: CMD.handshake2, encrypted: false, label: "handshake2" });
        this.state = 2;
        events.push({ kind: "handshake", step: 2 });
      } else events.push({ kind: "unexpected", state: 1, type: bytes[2], sub: bytes[3] });
      return { writes, events };
    }
    if (this.state === 2) {
      if (bytes[2] === 7 && bytes[3] === 2) {
        bytes.copy(this.challenge, 16, 6, 14);
        const { ok, key } = returnKey(this.challenge);
        if (!ok) { events.push({ kind: "auth-failed" }); return { writes, events }; }
        this.sessionKey = key;
        writes.push({ bytes: this.encryptCmd(CMD.handshake3), encrypted: true, label: "handshake3" });
        this.state = 3;
        events.push({ kind: "authenticated" });
      } else events.push({ kind: "unexpected", state: 2, type: bytes[2], sub: bytes[3] });
      return { writes, events };
    }
    // state 3: decrypt in place like the app
    const plain = aesDecryptBlock(bytes.subarray(0, 16), this.sessionKey);
    const parsed = parseDecrypted(plain);
    if (parsed.kind === "status") {
      if (parsed.unit !== undefined) this.unit = parsed.unit;
      if (parsed.measuring !== null) this.measuring = parsed.measuring;
    }
    if (parsed.kind === "state9") {
      if (parsed.b === 1) this.measuring = true;
      if (parsed.b === 2) this.measuring = false;
      if (parsed.b === 3) this.unit = 0;
      if (parsed.b === 4) this.unit = 1;
    }
    events.push({ ...parsed, decrypted: plain });
    return { writes, events };
  }
}
