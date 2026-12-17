/* Tee launch angle (2026-12-16): synthetic post-contact points with
 * known LA + radar EV -> estimateTeeLaunchAngle recovers LA within its
 * stated error; insufficient / no-radar / garbage points fail closed.
 * Also detectTeeTrail on synthetic dim fast ball (3-4 frames only,
 * where the standard >=5-point trail fails) and static rejection.
 * Real-video evidence (footage/2026-09-20 GH010166, tee swings, user
 * marks): ball faint white-on-white, candidates bat-dominated — the
 * estimator must reject those chains, tested here with the actual
 * chain points the probe found on swing 1.
 * Run: node test-tee-la.mjs */
import { readFileSync } from "fs";
import vm from "vm";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const bd = require("./ball-detect.js");

var failures = 0;
function check(name, cond, detail) {
  if (cond) { console.log("ok   " + name); return; }
  failures++;
  console.log("FAIL " + name + (detail ? " — " + detail : ""));
}
var SRC = readFileSync(new URL("./session.js", import.meta.url), "utf8");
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
  ["PROFILE", "CAM", "CONTACT_HEIGHT_M", "MPH_PER_MPS"].map(extractVar)
  .concat(["applyH", "invert3", "activeHomography", "imageToWorld",
   "worldToImage", "estimateTeeLaunchAngle"].map(extractFn))
  .concat(["var CageCalibration = {};"]).join("\n"), sb);
var run = (c) => vm.runInContext(c, sb);

// Synthetic tee trail: contact at world origin-ish anchor, first point
// 1 frame after contact, n points at 30fps, optional px noise (seeded).
function synthTee(mph, laDeg, sprayDeg, n, noisePx) {
  return run("(" + (function (mph, la, sp, n, noise) {
    var Hh = { H: PROFILE.homography.imageToGround,
               Hinv: invert3(PROFILE.homography.imageToGround) };
    var seed = worldToImage(Hh, 0, 0, CONTACT_HEIGHT_M);
    var speed = mph / MPH_PER_MPS;
    var lr = la * Math.PI / 180, sr = sp * Math.PI / 180;
    var vh = speed * Math.cos(lr);
    var vx = vh * Math.cos(sr), vy = vh * Math.sin(sr), vz = speed * Math.sin(lr);
    var trail = [], s = 12345;
    function rnd() { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648 - 0.5; }
    for (var k = 0; k < n; k++) {
      var age = (k + 1) / 30; // contact 1 frame before first point
      var uv = worldToImage(Hh, vx * age, vy * age,
        CONTACT_HEIGHT_M + vz * age - 4.905 * age * age);
      trail.push({ u: uv[0] + rnd() * 2 * noise, v: uv[1] + rnd() * 2 * noise,
                   t: k / 30 });
    }
    return { trail: trail, seedPx: { u: seed[0], v: seed[1] } };
  }).toString() + ")(" + [mph, laDeg, sprayDeg, n, noisePx].join(",") + ");");
}
function estimate(st, mph) {
  var diag = { contactSeedPx: st.seedPx, frameW: 1280 };
  sb.__diag = diag;
  var r = run("estimateTeeLaunchAngle(" + JSON.stringify(st.trail) +
    ",__diag," + (mph == null ? "null" : mph) + ");");
  return { r: r, diag: diag };
}

// 1. Known tee drives recovered within stated error (4 pts, 2px noise).
[[64, 24, 0], [43, 12, -10], [85, 32, 15], [55, 5, 0]].forEach(function (c) {
  var out = estimate(synthTee(c[0], c[1], c[2], 4, 2), c[0]);
  check("tee " + c[0] + "mph LA" + c[1] + " estimated", out.r.estimated === true,
    JSON.stringify(out.r));
  if (out.r.estimated) {
    check("  LA within stated ±" + out.r.launchAngleErrDeg + "° (got " +
      out.r.launchAngleDeg + "°)",
      Math.abs(out.r.launchAngleDeg - c[1]) <= Math.max(6, out.r.launchAngleErrDeg + 2));
    check("  labeled estimated, EV=radar",
      /camera-estimated/.test(out.r.launchAngleBasis) && out.r.exitVeloMph === c[0] &&
      out.r.tracked === false);
  }
});
// 2. Minimum 3 points still works clean.
(function () {
  var out = estimate(synthTee(64, 24, 0, 3, 0), 64);
  check("3-point clean tee estimated", out.r.estimated === true &&
    Math.abs(out.r.launchAngleDeg - 24) <= 6, JSON.stringify(out.r));
})();
// 2b. Noisy points (5px) + anchor offset 25px: estimate or fail closed,
// never a confident wrong LA.
(function () {
  var st = synthTee(64, 24, 0, 4, 5);
  st.seedPx = { u: st.seedPx.u + 25, v: st.seedPx.v - 15 };
  var out = estimate(st, 64);
  console.log("     noisy+offset anchor -> " + JSON.stringify(out.r));
  check("noisy/offset: within 10° or fails closed",
    !out.r.estimated || Math.abs(out.r.launchAngleDeg - 24) <= 10);
})();
// 3. Fail closed: 2 points, no radar, implausible radar.
check("2 points fails", estimate(synthTee(64, 24, 0, 2, 0), 64).r.estimated === false);
var noRadar = estimate(synthTee(64, 24, 0, 4, 0), null);
check("no radar fails named", noRadar.r.estimated === false &&
  /needs radar/.test(noRadar.r.reason), noRadar.r.reason);
check("implausible radar fails", estimate(synthTee(64, 24, 0, 4, 0), 200).r.estimated === false);
// 4. Garbage points (bat-like arc from real 2026-09-20 tee video probe,
//    swing 1 chain at 1280x720, seed at tee marks 0.723/0.59) must not
//    produce an LA at plausible radar speeds.
(function () {
  var chain = [[789,408],[741,396],[749,340],[745,292],[694,229]]
    .map(function (p, i) { return { u: p[0], v: p[1], t: i / 30 }; });
  [43, 64, 85].forEach(function (mph) {
    var diag = { contactSeedPx: { u: 0.723 * 1280, v: 0.59 * 720 }, frameW: 1280 };
    sb.__diag = diag;
    var r = run("estimateTeeLaunchAngle(" + JSON.stringify(chain) +
      ",__diag," + mph + ");");
    console.log("     real-video bat chain @" + mph + "mph -> " +
      (r.estimated ? "LA " + r.launchAngleDeg + "±" + r.launchAngleErrDeg +
        " rmse " + r.fitRmsePx : r.reason));
    check("real bat chain @" + mph + "mph fails closed or rmse-gated",
      r.estimated === false, JSON.stringify(r));
  });
})();
// 5. Random jitter points fail.
(function () {
  var pts = [[600,300],[640,290],[610,340],[660,320]]
    .map(function (p, i) { return { u: p[0], v: p[1], t: i / 30 }; });
  var st = synthTee(64, 24, 0, 4, 0);
  var diag = { contactSeedPx: st.seedPx, frameW: 1280 };
  sb.__diag = diag;
  var r = run("estimateTeeLaunchAngle(" + JSON.stringify(pts) + ",__diag,64);");
  check("jitter fails closed", r.estimated === false, JSON.stringify(r));
})();

// --- detectTeeTrail on synthetic frames ---
function makeFrame(W, H, fill) {
  var data = new Uint8ClampedArray(W * H * 4);
  for (var i = 0; i < W * H; i++) {
    data[i*4] = fill; data[i*4+1] = fill; data[i*4+2] = fill; data[i*4+3] = 255;
  }
  return { data: data };
}
function drawBlob(fr, W, H, cx, cy, r, bright) {
  for (var y = Math.floor(cy-r); y <= Math.ceil(cy+r); y++)
    for (var x = Math.floor(cx-r); x <= Math.ceil(cx+r); x++) {
      if (x < 0 || x >= W || y < 0 || y >= H) continue;
      if ((x-cx)*(x-cx) + (y-cy)*(y-cy) <= r*r) {
        var i = (y*W+x)*4; fr.data[i] = bright; fr.data[i+1] = bright; fr.data[i+2] = bright;
      }
    }
}
(function () {
  // Dim fast ball visible only 4 frames post-contact (tee reality):
  // standard trail must fail (<5), tee trail must find >=3.
  var W = 1280, H = 720, frames = [];
  for (var f = 0; f < 10; f++) {
    var fr = makeFrame(W, H, 25);
    if (f >= 1 && f <= 4) drawBlob(fr, W, H, 500 + f * 110, 450 - f * 55, 5, 115);
    frames.push(fr);
  }
  var times = frames.map(function (_, i) { return i / 30; });
  var seed = { x: 500 / W, y: 450 / H };
  var dStd = {}, dTee = {};
  var std = bd.detectBallTrail(frames, W, H, seed, times, dStd);
  var tee = bd.detectTeeTrail(frames, W, H, seed, times, dTee);
  check("standard fails on 4-frame tee ball", !std, "std=" + (std && std.length));
  check("tee trail finds >=3 pts", !!tee && tee.length >= 3,
    "tee=" + (tee && tee.length) + " " + (dTee.teeFailReason || ""));
  if (tee) check("tee trail moves up-right",
    tee[tee.length-1].u > tee[0].u + 70 && tee[tee.length-1].v < tee[0].v);
  // Static scene: no tee trail, named reason.
  var empty = [];
  for (var g = 0; g < 10; g++) empty.push(makeFrame(W, H, 25));
  var dE = {};
  check("static: no tee trail", bd.detectTeeTrail(empty, W, H, seed, times, dE) === null &&
    /no moving ball/.test(dE.teeFailReason || ""), dE.teeFailReason);
})();

// 6. Wiring: tee estimate feeds LAST LA / TV / diag with est labeling.
check("LAST LA accepts estimated", /result\.tracked \|\| result\.estimated/.test(SRC));
check("diag explains tee", /tee pts/.test(SRC) && /TEE LA EST/.test(SRC));
check("trackBall runs tee search", /detectTeeTrail\(frames/.test(SRC));

console.log(failures ? failures + " FAILURES" : "ALL PASS");
process.exit(failures ? 1 : 0);
