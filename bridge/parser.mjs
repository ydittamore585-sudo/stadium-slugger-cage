/* Smart Coach packet parser — shared logic with session/radar.js.
   Pocket Radar publishes no BLE protocol, so this only reports mph when a
   value is literally encoded in the bytes (25–130), labeled with its basis.
   Never fabricates a number. */
export function plausible(mph) { return mph >= 25 && mph <= 130; }

export function parsePacket(bytes) {
  if (!bytes || !bytes.length) return null;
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
  const hits = [];
  for (let j = 0; j < bytes.length; j++) if (plausible(bytes[j])) hits.push(bytes[j]);
  if (hits.length === 1) return { mph: hits[0], basis: "lone-byte" };
  return null;
}

export function hex(bytes) {
  return Array.from(bytes, (b) => ("0" + b.toString(16)).slice(-2)).join(" ");
}

export function packetMessage(serviceUuid, charUuid, bytes, ts = Date.now()) {
  const parsed = parsePacket(bytes);
  const msg = {
    type: "packet",
    ts,
    service: serviceUuid,
    uuid: charUuid,
    hex: hex(bytes),
  };
  if (parsed) { msg.mph = parsed.mph; msg.basis = parsed.basis; }
  return msg;
}
