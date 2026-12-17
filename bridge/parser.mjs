/* Smart Coach packet parser — shared logic with session/radar.js.
 *
 * Real protocol (reverse-engineered 2026-12-16 from Pocket Radar app
 * v2.6.2, see protocol.mjs): post-auth packets are AES-128 encrypted;
 * after decryption a speed packet is 16 bytes with [2]=1,[3]=0 and
 * mph = byte13. The bridge sends the DECRYPTED hex to the page, so the
 * page can re-verify mph from the bytes. Raw/encrypted 16-byte packets
 * never produce mph here — no lone-byte guessing on protocol packets.
 * Small generic encodings (ascii/uint8/uint16) remain only for the mock
 * and non-Smart-Coach discovery traffic. Never fabricates a number. */
export function plausible(mph) { return mph >= 25 && mph <= 130; }

export function parsePacket(bytes) {
  if (!bytes || !bytes.length) return null;
  if (bytes.length === 16) {
    // Decrypted Smart Coach packet (f1.java): type 1/0, mph = byte13.
    if (bytes[2] === 1 && bytes[3] === 0 && bytes[13] > 0)
      return { mph: bytes[13] & 0xff, basis: "smartcoach-type1-byte13" };
    return null;
  }
  let text = "";
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
  const mm = text.match(/(\d{2,3}(?:\.\d)?)\s*(?:mph)?/i);
  if (mm && /^[\x20-\x7e\r\n]+$/.test(text)) {
    const a = parseFloat(mm[1]);
    if (plausible(a)) return { mph: a, basis: "ascii" };
  }
  if (bytes.length === 1 && plausible(bytes[0]))
    return { mph: bytes[0], basis: "uint8" };
  if (bytes.length === 2) { // uint16 guess only for exact 2-byte packets
    const le = bytes[0] | (bytes[1] << 8), be = (bytes[0] << 8) | bytes[1];
    if (plausible(le / 10)) return { mph: le / 10, basis: "uint16le/10" };
    if (plausible(be / 10)) return { mph: be / 10, basis: "uint16be/10" };
    if (plausible(le)) return { mph: le, basis: "uint16le" };
    if (plausible(be)) return { mph: be, basis: "uint16be" };
  }
  return null;
}

export function hex(bytes) {
  return Array.from(bytes, (b) => ("0" + b.toString(16)).slice(-2)).join(" ");
}

export function packetMessage(serviceUuid, charUuid, bytes, ts = Date.now(), extra = {}) {
  const parsed = parsePacket(bytes);
  const msg = {
    type: "packet",
    ts,
    service: serviceUuid,
    uuid: charUuid,
    hex: hex(bytes),
    ...extra,
  };
  if (parsed) { msg.mph = parsed.mph; msg.basis = parsed.basis; }
  return msg;
}
