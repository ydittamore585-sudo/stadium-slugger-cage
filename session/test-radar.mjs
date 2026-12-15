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
t("lone byte", parsePacket([0, 0, 88, 0]), { mph: 88, basis: "lone-byte" });
t("implausible low", parsePacket([12]), null);
t("implausible high", parsePacket([200]), null);
t("empty", parsePacket([]), null);
t("ambiguous", parsePacket([50, 60, 70]), null);
console.log(pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
