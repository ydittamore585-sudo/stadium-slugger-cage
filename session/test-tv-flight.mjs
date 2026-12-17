/* TV ball-in-play flight plan (2026-12-16): buildTvFlight extracted
   verbatim from session.js. Real EV+LA only; landing projected.
   Run: node test-tv-flight.mjs */
import { readFileSync } from "fs";
import vm from "vm";
let fail = 0;
const check = (n, c, d) => { console.log((c ? "ok   " : "FAIL ") + n + (c || !d ? "" : " — " + d)); if (!c) fail++; };
const SRC = readFileSync(new URL("./session.js", import.meta.url), "utf8");
function extractFn(name) {
  const m = SRC.match(new RegExp("function " + name + "\\s*\\("));
  if (!m) throw new Error("function " + name + " not found");
  const brace = SRC.indexOf("{", m.index); let depth = 0;
  for (let i = brace; i < SRC.length; i++) {
    if (SRC[i] === "{") depth++;
    else if (SRC[i] === "}" && --depth === 0) return SRC.slice(m.index, i + 1);
  }
  throw new Error("unbalanced " + name);
}
const sb = {}; vm.createContext(sb);
vm.runInContext("var MPH_PER_MPS=2.23694, CONTACT_HEIGHT_M=0.914, TV_FENCE_FT=320;\n" +
  extractFn("simulateCarryM") + "\n" + extractFn("projectedRangeFt") + "\n" + extractFn("buildTvFlight"), sb);
const F = (ev, la, sp) => vm.runInContext(
  `buildTvFlight(${ev},${la},${sp === undefined ? "undefined" : sp})`, sb);

// 95 mph / 28 deg center: sane projected carry, path plate->landing.
const f = F(95, 28, 0);
check("95/28 flight built", !!f);
check("distance 320-430 ft projected", f && f.distanceFt > 320 && f.distanceFt < 400, f && f.distanceFt);
check("over 320 wall flagged", f && f.overFence === true && /past the 320/.test(f.wallLabel));
check("isEstimate + projected summary", f && f.isEstimate === true && /projected/.test(f.summary));
check("path 41 pts, starts plate, ends landing, z>=0, apex mid",
  f && f.pathM.length === 41 && f.pathM[0].xM === 0 &&
  f.landingM === f.pathM[40] && f.pathM.every(p => p.zM >= 0) &&
  Math.max(...f.pathM.map(p => p.zM)) > 15);
check("duration sane", f && f.durationMs > 2500 && f.durationMs < 6000, f && f.durationMs);
// Spray sign: pull (left, +spray) lands yM negative (receiver +yM=right).
check("pull lands left (yM<0)", F(90, 25, 25).landingM.yM < 0);
check("oppo lands right (yM>0)", F(90, 25, -25).landingM.yM > 0);
check("center yM=0", F(90, 25, 0).landingM.yM === 0);
// Honesty gates: no LA / EV alone / grounder / implausible -> null.
check("no LA -> null", F(95, null, 0) === null);
check("EV only (LA undefined) -> null", F(95, undefined, 0) === null);
check("grounder LA<=0 -> null", F(95, 0, 0) === null && F(95, -5, 0) === null);
check("implausible EV -> null", F(10, 25, 0) === null && F(200, 25, 0) === null);
check("foul spray -> null", F(95, 28, 70) === null);
check("weak pop short of wall", (() => { const g = F(60, 20, 0);
  return g && g.distanceFt < 320 && g.overFence === false; })());
// Wiring in source: tracked + radar-attach send flight; pitching null.
check("tracked push sends buildTvFlight",
  /flight: buildTvFlight\(result\.exitVeloMph, result\.launchAngleDeg/.test(SRC));
check("radar attach sends buildTvFlight with measured mph",
  /buildTvFlight\(mph, best\.result\.launchAngleDeg/.test(SRC));
check("pitching push flight null",
  /mode: "pitching", exitVeloMph: mph,\s*\n\s*launchAngleDeg: null, flight: null/.test(SRC));
console.log(fail ? `\n${fail} FAILED` : "\nALL PASS");
process.exit(fail ? 1 : 0);
