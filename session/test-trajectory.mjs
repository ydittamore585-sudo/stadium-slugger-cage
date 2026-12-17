/* Trajectory pipeline end to end (2026-12-16, "need to check trajectory"):
 * synthetic ball-track points -> ballistic fit -> EV / LA / projected
 * distance; honest failure reasons; Dec 14 field cases (singular,
 * implausible z0); LAST LA / TV LA only on a real fit.
 * Functions extracted VERBATIM from session.js. Run: node test-trajectory.mjs */
import { readFileSync } from "fs";
import vm from "vm";

var failures = 0;
function check(name, cond, detail) {
  if (cond) { console.log("ok   " + name); return; }
  failures++;
  console.log("FAIL " + name + (detail ? " — " + detail : ""));
}
var SRC = readFileSync(new URL("./session.js", import.meta.url), "utf8");
var RECV = readFileSync(new URL("../cast/receiver.html", import.meta.url), "utf8");

function extractFn(name) {
  var m = SRC.match(new RegExp("function " + name + "\\s*\\("));
  if (!m) throw new Error("function " + name + " not found");
  var brace = SRC.indexOf("{", m.index), depth = 0;
  for (var i = brace; i < SRC.length; i++) {
    if (SRC[i] === "{") depth++;
    else if (SRC[i] === "}" && --depth === 0) return SRC.slice(m.index, i + 1);
  }
  throw new Error("unbalanced " + name);
}
function extractVar(name) {
  var key = "var " + name + " = ";
  var si = SRC.indexOf(key);
  if (si < 0) throw new Error("var " + name + " not found");
  var i = si + key.length, depth = 0, instr = null;
  for (; i < SRC.length; i++) {
    var ch = SRC[i];
    if (instr) { if (ch === instr && SRC[i - 1] !== "\\") instr = null; continue; }
    if (ch === '"' || ch === "'") { instr = ch; continue; }
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") depth--;
    else if (ch === ";" && depth === 0)
      return "var " + name + " = " + SRC.slice(si + key.length, i) + ";";
  }
  throw new Error("unterminated " + name);
}
var sb = {};
vm.createContext(sb);
vm.runInContext(
  ["PROFILE", "CAM", "CONTACT_HEIGHT_M", "FIT_RMSE_GATE_PX",
   "VPERP_NOISE_PXPS", "CONTACT_LAG_S", "MPH_PER_MPS"].map(extractVar)
  .concat(["applyH", "invert3", "solveN", "activeHomography",
   "activeHeightScale", "imageToWorld", "worldToImage", "ballisticFit",
   "simulateCarryM", "projectedRangeFt", "analyzeSwing"].map(extractFn))
  .concat(["var CageCalibration = {};"]).join("\n"), sb);
var run = (c) => vm.runInContext(c, sb);

// Synthetic trail with known truth through the real homography.
function synth(speedMps, launchDeg, z0) {
  return run("(" + (function (sp, la, zz) {
    var Hh = { H: PROFILE.homography.imageToGround,
               Hinv: invert3(PROFILE.homography.imageToGround) };
    var lr = la * Math.PI / 180;
    var vx = sp * Math.cos(lr), vz = sp * Math.sin(lr), trail = [];
    for (var k = 0; k < 8; k++) {
      var t = k / 30;
      var uv = worldToImage(Hh, vx * t, 0, zz + vz * t - 4.905 * t * t);
      trail.push({ u: uv[0], v: uv[1], t: t });
    }
    var seed = worldToImage(Hh, 0, 0, CONTACT_HEIGHT_M);
    return { trail: trail, seedPx: { u: seed[0], v: seed[1] } };
  }).toString() + ")(" + speedMps + "," + launchDeg + "," +
    (z0 == null ? "CONTACT_HEIGHT_M" : z0) + ");");
}
function analyze(st) {
  var diag = { contactSeedPx: st.seedPx };
  sb.__diag = diag;
  var r = run("analyzeSwing(" + JSON.stringify(st.trail) + ",__diag);");
  return { r: r, diag: diag };
}

// 1. Known drive: 35 m/s (~78 mph) at 25 deg -> EV/LA recovered, distance projected.
(function () {
  var out = analyze(synth(35, 25));
  check("drive tracked", out.r.tracked === true, JSON.stringify(out.r));
  check("EV recovered ~78mph", Math.abs(out.r.exitVeloMph - 78.3) < 8,
    out.r.exitVeloMph && out.r.exitVeloMph.toFixed(1));
  check("LA recovered ~25deg", out.r.launchAngleDeg != null &&
    Math.abs(out.r.launchAngleDeg - 25) < 6,
    out.r.launchAngleDeg && out.r.launchAngleDeg.toFixed(1));
  var range = run("projectedRangeFt(" + out.r.exitVeloMph + "," +
    out.r.launchAngleDeg + ");");
  check("projected distance sane (200-450ft)", range > 200 && range < 450,
    range && Math.round(range) + "ft");
  check("fit forensics in diag", out.diag.fitStage === null &&
    typeof out.diag.fitRmsePx === "number");
})();
// 2. Flat line drive: tracked, but LA below noise floor -> null, never fake 0.
(function () {
  var out = analyze(synth(30, 0));
  check("flat drive tracked or honest fail",
    out.r.tracked === true || typeof out.r.reason === "string",
    JSON.stringify(out.r));
  if (out.r.tracked)
    check("flat drive LA is null or near 0, not fabricated",
      out.r.launchAngleDeg === null || Math.abs(out.r.launchAngleDeg) < 4,
      JSON.stringify(out.r.launchAngleDeg));
  check("no LA -> no projected distance",
    run("projectedRangeFt(80, null);") === null);
})();
// 3. Dec 14: singular (flat timestamps) -> named reason, no numbers.
(function () {
  var flat = [0, 1, 2, 3, 4, 5].map((k) => ({ u: 600 + k * 10, v: 300, t: 1.0 }));
  var r = run("analyzeSwing(" + JSON.stringify(flat) + ",{});");
  check("singular -> fit failed reason",
    r.tracked === false && /trajectory fit failed \(normal equations singular/.test(r.reason),
    JSON.stringify(r.reason));
  check("singular -> no EV/LA", r.exitVeloMph === undefined && r.launchAngleDeg === undefined);
})();
// 4. Dec 14: implausible z0 (-2.22 m) -> fail closed or named implausible.
(function () {
  var out = analyze(synth(25, 20, -2.22));
  check("implausible z0 fails closed",
    out.r.tracked === false && typeof out.r.reason === "string",
    JSON.stringify(out.r));
  console.log("     (z0 case reason: " + out.r.reason + ")");
})();
// 5. No track / short trail honest reasons.
(function () {
  var r = run("analyzeSwing(null,{});");
  check("null trail -> ball not tracked reliably",
    r.tracked === false && r.reason === "ball not tracked reliably");
  r = run("analyzeSwing([{u:1,v:2,t:0}],{});");
  check("short trail reason", r.tracked === false && /trail too short/.test(r.reason));
})();
// 6. LAST LA only on real fit; TV carries LA when present.
check("lastLA set only inside tracked/estimated block",
  /if \(result\.tracked \|\| result\.estimated\) \{[\s\S]{0,400}state\.lastLA = result\.launchAngleDeg;/.test(SRC));
check("TV swing push carries launchAngleDeg",
  /CageCast\.swing\(\{[\s\S]{0,300}launchAngleDeg: result\.launchAngleDeg/.test(SRC));
check("receiver shows LA + trajectory when EV+LA present",
  /launchAngleDeg/.test(RECV) && /drawTrajectory|onFlight/.test(RECV));
check("ball diag surfaces fit stage/rmse/LA",
  /fit: " \+ diag\.fitStage/.test(SRC) && /fit rmse/.test(SRC) &&
  /projected \(estimate\)/.test(SRC));

console.log(failures ? failures + " FAILURES" : "ALL PASS");
process.exit(failures ? 1 : 0);
