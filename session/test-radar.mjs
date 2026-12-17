import { createRequire } from "module";
const { parsePacket } = createRequire(import.meta.url)("./radar.js");
let pass = 0, fail = 0;
const t = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log((ok ? "PASS" : "FAIL") + " " + name + " got=" + JSON.stringify(got));
  ok ? pass++ : fail++;
};
t("ascii 91", parsePacket([...Buffer.from("91 mph\r\n")]), { mph: 91, basis: "ascii" });
t("uint8 102", parsePacket([102]), { mph: 102, basis: "uint8" });
t("u16le/10 96.0", parsePacket([0xC0, 0x03]), { mph: 96, basis: "uint16le/10" });
// Decrypted Smart Coach speed packet (app v2.6.2): type 1/0, mph=byte13.
t("smartcoach type1", parsePacket([0,0,1,0,0,0,0,0,0,0,0,0,0,88,0,0]),
  { mph: 88, basis: "smartcoach-type1-byte13" });
// Raw encrypted / unknown 16-byte packets must never yield mph.
t("encrypted 16B no mph", parsePacket([0x24,0x6b,0x8c,0x65,0x19,0xce,0x38,0xa9,0x49,0x81,0x4d,0xc5,0xbe,0x8d,0x85,0xac]), null);
t("lone byte no guess", parsePacket([0, 0, 88, 0]), null);
t("implausible low", parsePacket([12]), null);
t("implausible high", parsePacket([200]), null);
t("empty", parsePacket([]), null);
t("ambiguous", parsePacket([50, 60, 70]), null);
console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
