/* Hitting / Pitching modes + simple main screen (2026-12-16).
 * Pure helpers extracted VERBATIM from session.js; layout checked
 * against index.html structure. Run: node test-modes.mjs */
import { readFileSync } from "fs";
import vm from "vm";

var failures = 0;
function check(name, cond, detail) {
  if (cond) { console.log("ok   " + name); return; }
  failures++;
  console.log("FAIL " + name + (detail ? " — " + detail : ""));
}
var SRC = readFileSync(new URL("./session.js", import.meta.url), "utf8");
var HTML = readFileSync(new URL("./index.html", import.meta.url), "utf8");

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
var sb = {};
vm.createContext(sb);
vm.runInContext(
  ["normalizeMode", "modeLabels", "entryTimeMs", "findNearestEntry",
   "shouldLogSwing"].map(extractFn).join("\n"), sb);
var run = (c) => vm.runInContext(c, sb);

check("normalizeMode pitching", run("normalizeMode('pitching')") === "pitching");
check("normalizeMode default hitting",
  run("normalizeMode('x')") === "hitting" && run("normalizeMode(null)") === "hitting");
var lh = run("modeLabels('hitting')"), lp = run("modeLabels('pitching')");
check("hitting labels", lh.count === "Swings" && lh.speed === "Last EV" && lh.log === "Swing Log");
check("pitching labels", lp.count === "Pitches" && lp.speed === "Last Pitch" && lp.log === "Pitch Log");
check("swing logging gated to hitting",
  run("shouldLogSwing('hitting')") === true && run("shouldLogSwing('pitching')") === false);
// Radar attach: nearest swing by real timestamps (atMs and ISO both).
var entries = [
  { id: 1, atMs: 10000, time: new Date(10000).toISOString() },
  { id: 2, time: new Date(20000).toISOString() }
];
sb.__e = entries;
check("nearest entry within 5s", run("findNearestEntry(__e, 21500, 5000).id") === 2);
check("no entry outside 5s", run("findNearestEntry(__e, 40000, 5000)") === null);
check("entryTimeMs ISO fallback", run("entryTimeMs(__e[1])") === 20000);

// Layout: main screen essentials, rest in Advanced / More tools.
function idx(id) { return HTML.indexOf('id="' + id + '"'); }
var adv = idx("advanced-setup"), more = idx("more-tools");
check("mode toggle on main screen", idx("mode-hitting") > 0 && idx("mode-hitting") < adv &&
  idx("mode-pitching") < adv);
check("Cast on main screen (not buried)", idx("btn-cast") > 0 && idx("btn-cast") < adv);
check("big last speed + count on main screen",
  idx("m-ev") < adv && idx("m-swings") < adv && idx("m-speed-label") < adv);
check("Start/Stop on main screen", idx("btn-start") < adv && idx("btn-stop") < adv);
["btn-radar", "bridge-status", "btn-clear-swings", "camera-picker-row",
 "crack-sens", "ball-diag"].forEach(function (id) {
  check(id + " up front in Advanced", idx(id) > adv && idx(id) < more);
});
["btn-mark", "btn-download", "btn-download-swings", "source-picker",
 "mic-picker-row", "cast-panel", "calib-panel", "bat-cal-btn",
 "radar-log", "btn-gopro-ble", "clip-toggle", "btn-sound",
 "profile-details"].forEach(function (id) {
  check(id + " hidden in More tools (not deleted)", idx(id) > more);
});
check("build bumped", /session\.js\?v=20261216f/.test(HTML));
check("pitch entry created by radar in pitching",
  /state\.mode === "pitching"[\s\S]{0,600}state\.pitches\.push\(entry\)/.test(SRC));
check("clear is per-mode",
  /state\.mode === "pitching"[\s\S]{0,200}state\.pitches = \[\]/.test(SRC));
check("mode persisted", /localStorage\.setItem\(MODE_KEY, mode\)/.test(SRC));
check("TV pushes carry mode", (SRC.match(/mode: "pitching"/g) || []).length >= 2 &&
  (SRC.match(/mode: "hitting"/g) || []).length >= 3);

// TV receiver mode labels (2026-12-16 bug: TV showed "10 swings" pitching)
var RCV = readFileSync(new URL("../cast/receiver.html", import.meta.url), "utf8");
var SND = readFileSync(new URL("../cast/cast-sender.js", import.meta.url), "utf8");
["sess-count-lbl","sb-count-lbl","sess-avg-lbl","sb-avg-lbl","sess-max-lbl","sb-max-lbl"].forEach(function(id){
  check("receiver label id "+id, RCV.includes("id=\""+id+"\"") && RCV.includes("set(\""+id+"\"") || RCV.includes("set('"+id+"'"));
});
check("receiver PITCHES label", /PITCHES/.test(RCV) && /AVG PITCH SPEED/.test(RCV) && /MAX PITCH SPEED/.test(RCV));
check("receiver per-mode records/counts", /recordsByMode/.test(RCV) && /countByMode/.test(RCV));
check("sender passes count", /count: \(typeof s\.count/.test(SND));
check("session pushes carry count", (SRC.match(/count: (state\.(swing|pitch)Count|modeCount)/g)||[]).length >= 6);
check("receiver build bumped", /cast build 20261216f/.test(RCV));

console.log(failures ? failures + " FAILURES" : "ALL PASS");
process.exit(failures ? 1 : 0);
