// Stadium Slugger cast receiver — perspective field projection tests.
//
// The receiver's field card is ORIGINAL vector art drawn in code
// (drawField in receiver.html, shipped Dec 16 2026; no photograph).
// Field shapes and ball flight share the same projector. This harness
// executes the page's ACTUAL projection block (between the
// @testable-projection markers) and asserts field geometry anchors
// (plate/mound/bases/CF wall) so landings can't silently drift.
//
// Run: node cast/test-field-projection.mjs        (exit 0 = all pass)
// Also syntax-checks the receiver's inline script with node --check.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const html = readFileSync(join(ROOT, 'receiver.html'), 'utf8');

let pass = 0;
let fail = 0;
function check(cond, msg) {
  if (cond) { pass++; }
  else { fail++; console.error('FAIL:', msg); }
}
const approx = (a, b, tol = 0.6) => Math.abs(a - b) <= tol;

// --- 1. Inline script syntax --------------------------------------------
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
if (!scriptMatch) { console.error('FAIL: no inline <script> block found'); process.exit(1); }
const inlineJs = scriptMatch[1];
const tmpJs = join(tmpdir(), 'receiver-inline-check.js');
writeFileSync(tmpJs, inlineJs);
try {
  execFileSync('node', ['--check', tmpJs], { stdio: 'pipe' });
  check(true, 'inline script parses (node --check)');
} catch (e) {
  check(false, 'inline script parses (node --check): ' + (e.stderr || e.message));
}

// --- 2. Extract + execute the real projection block ----------------------
const blockMatch = inlineJs.match(/\/\/ @testable-projection-start([\s\S]*?)\/\/ @testable-projection-end/);
if (!blockMatch) { console.error('FAIL: @testable-projection block not found'); process.exit(1); }
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(blockMatch[1], sandbox);
const { fieldPhysicsPointToSvg, clampToField, ballPose, PERSP, perspScale } = sandbox;
check(typeof fieldPhysicsPointToSvg === 'function', 'projector extracted from receiver.html');
check(typeof ballPose === 'function', 'ballPose extracted from receiver.html');

// --- 3. Projector geometry vs the field anchors -----------------
const P = (xM, yM) => fieldPhysicsPointToSvg({ xM, yM });
const plate = P(0, 0);
check(approx(plate.x, 278.4, 1) && approx(plate.y, 288.6, 1),
  `plate at home plate (got ${plate.x.toFixed(1)},${plate.y.toFixed(1)})`);
// Infield landmarks match the measured field positions (fit residuals).
check(Math.hypot(P(18.4, 0).x - 272.5, P(18.4, 0).y - 241.8) <= 8, 'mound at field position (<=8 px)');
check(Math.hypot(P(19.4, 19.4).x - 378.0, P(19.4, 19.4).y - 256.0) <= 15, '1st base at field position (<=15 px)');
check(Math.hypot(P(19.4, -19.4).x - 182.0, P(19.4, -19.4).y - 256.0) <= 15, '3rd base at field position (<=15 px)');
// Fence (320 ft) matches the CF wall base.
const FT = 320 / 3.28084;
check(Math.hypot(P(FT, 0).x - 279.6, P(FT, 0).y - 91.3) <= 6, 'center-field wall at field position (<=6 px)');
// Lateral scale is decoupled (photo foreshortening): the lateral px/m at
// the plate matches the measured base span, and it shrinks with depth.
check(approx(perspScale(0), PERSP.s0, 0.01), 'lateral scale at plate equals s0');
check(perspScale(60) < perspScale(19.4) && perspScale(19.4) < perspScale(0), 'lateral scale shrinks with depth');
check(approx(P(19.4, 19.4).x - P(19.4, -19.4).x, 2 * 19.4 * perspScale(19.4), 0.5), 'base span matches lateral scale');
// Depth is monotonic and asymptotes at the horizon, never past it.
let prevY = Infinity;
let mono = true;
for (let v = 0; v <= 500; v += 5) {
  const y = P(v, 0).y;
  if (y > prevY + 1e-9 || y <= PERSP.horizonY) mono = false;
  prevY = y;
}
check(mono, 'further out is always higher on screen, never past the horizon');
// Lateral symmetry.
const sl = P(60, -40), sr = P(60, 40);
check(Math.abs((PERSP.cx - sl.x) - (sr.x - PERSP.cx)) < 0.01, 'left/right symmetric');
// Over-the-wall shots land above the wall base (in the stands band);
// the clamp keeps even a 600 ft shot on the card.
for (const dFt of [330, 380, 420, 500]) {
  const p = P(dFt / 3.28084, 0);
  check(p.y < 91.3 && p.y > PERSP.horizonY, `${dFt} ft homer lands above the wall (y=${p.y.toFixed(1)})`);
}
const p600 = clampToField(P(600 / 3.28084, 0));
check(p600.y === 10 && p600.x >= 10 && p600.x <= 550, '600 ft shot clamps on the card');
// A grounder-strength landing near the plate stays in the infield dirt.
const g = P(8, 2);
check(g.y > 240 && g.y <= 288.6, `short landing in the infield (y=${g.y.toFixed(1)})`);
// Clamp keeps everything on the card.
const cl = clampToField({ x: -50, y: 999 });
check(cl.x === 10 && cl.y === 390, 'clampToField bounds');
const cl2 = clampToField(P(600 / 3.28084, 120));
check(cl2.x <= 550 && cl2.y >= 10, 'extreme spray still clamped on card');

// --- 4. Ball pose across a full flight ------------------------------------
// Sample physics path: 380 ft center-field fly, apex ~30 m.
const pathM = [];
for (let i = 0; i <= 40; i++) {
  const t = i / 40;
  pathM.push({ xM: 115.8 * t, yM: 0, zM: 4 * 30 * t * (1 - t) });
}
const pathSvg = pathM.map((p) => P(p.xM, p.yM));
const f = { pathM };
let ballOk = true;
let apexY = Infinity;
for (let i = 0; i <= 40; i++) {
  const pose = ballPose(f, pathSvg, (i / 40) * (pathSvg.length - 1));
  const ballY = pose.y - pose.lift;
  if (!(pose.x >= 0 && pose.x <= 560 && ballY >= 8 && ballY <= 400)) ballOk = false;
  if (!(pose.r >= 3 && pose.r <= 7)) ballOk = false;
  if (!(pose.lift >= 0)) ballOk = false;
  if (ballY < apexY) apexY = ballY;
}
// Apex is the highest point on screen; the ball ends on its landing spot.
const lastPose = ballPose(f, pathSvg, pathSvg.length - 1);
check(ballOk && apexY < 220, 'ball stays on card, radius 3..7, lift >= 0, apex above the wall');
check(lastPose.lift < 0.01 && Math.abs((lastPose.y - lastPose.lift) - P(115.8, 0).y) < 1,
  'ball settles exactly on its projected landing spot');
// A low liner (apex ~6 m) never lifts the ball out of the field.
const linerM = [];
for (let i = 0; i <= 20; i++) {
  const t = i / 20;
  linerM.push({ xM: 70 * t, yM: 12 * t, zM: 4 * 6 * t * (1 - t) });
}
const linerSvg = linerM.map((p) => P(p.xM, p.yM));
const lp = ballPose({ pathM: linerM }, linerSvg, 10);
check(lp.y - lp.lift > 100 && lp.y - lp.lift < 288.6, 'liner ball stays in the field');
// Ground ball pose (z = 0): no lift, ball on the ground track.
const gb = ballPose({ pathM: [{ xM: 0, yM: 0, zM: 0 }, { xM: 12, yM: 3, zM: 0 }] },
  [{ x: 278.4, y: 288.6 }, P(12, 3)], 1);
check(gb.lift === 0, 'ground ball has zero lift');

// --- 5. Original drawn field, no photo --------------------------------
check(html.includes('<g id="field-bg"></g>'), 'field SVG has drawn-field group');
check(html.includes('function drawField()'), 'drawField present');
check(!html.includes('ballpark-composite.jpg') && !html.includes('ballpark.jpg'),
  'no ballpark photo referenced');
check(!existsSync(join(ROOT, 'ballpark-composite.jpg')) && !existsSync(join(ROOT, 'ballpark.jpg')),
  'no ballpark photo files in cast/');
check(html.includes('viewBox="0 0 560 400"'), 'field SVG is the wide 560x400 viewBox');

// --- 6. Every element the script touches exists ---------------------------
const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const refs = new Set([
  ...[...inlineJs.matchAll(/el\('([^']+)'\)/g)].map((m) => m[1]),
  ...[...inlineJs.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]),
]);
let missing = [];
for (const id of refs) if (!ids.has(id)) missing.push(id);
check(missing.length === 0, 'all script-referenced ids exist' + (missing.length ? ': ' + missing.join(',') : ''));
// Dynamic flight layers keep their ids (animation wiring untouched).
for (const id of ['spray', 'trail-line', 'comet', 'pulse1', 'pulse2', 'ball', 'landing', 'dist-label', 'traj-info', 'field']) {
  check(ids.has(id), `flight layer #${id} present`);
}

// --- 7. SVG tag balance ----------------------------------------------------
const svg = html.match(/<svg id="field"[\s\S]*?<\/svg>/);
let balanced = !!svg;
if (svg) {
  const voidTags = new Set(['line', 'circle', 'ellipse', 'rect', 'path', 'polyline', 'polygon', 'stop', 'use', 'image']);
  const stack = [];
  for (const m of svg[0].matchAll(/<\/?([a-zA-Z]+)(?:\s[^>]*?)?(\/?)>/g)) {
    const [, tag, selfClose] = m;
    const isClose = m[0].startsWith('</');
    if (isClose) {
      if (stack.length === 0 || stack.pop() !== tag) { balanced = false; break; }
    } else if (!selfClose && !voidTags.has(tag)) {
      stack.push(tag);
    }
  }
  if (stack.length !== 0) balanced = false;
}
check(balanced, 'field SVG tags balance');

// --- 8. Honesty contract still intact in the source -------------------------
check(inlineJs.includes("if (msg.flight && msg.mode !== 'pitching') onFlight(msg)"),
  'flight only animates with payload, never pitching');
check(html.includes('projected'), 'landing labeled projected');
check(html.includes('cast build 20261217a'), 'footer build tag bumped to 20261217a');
check(html.includes('Waiting for swing data...'), 'waiting state text intact');

// --- 9. Stadium atmosphere (build 20261217a) ------------------------------
check(html.includes('crowd-tier') && html.includes('@keyframes crowdCheer'),
  'crowd tiers + cheer animation present');
check(html.includes('id="board-main"') && html.includes('id="board-sub"'),
  'scoreboard dynamic text present');
check(inlineJs.includes('function updateBoard(msg)') && inlineJs.includes('updateBoard(msg);'),
  'scoreboard wired to swing pushes');
check(inlineJs.includes("document.body.classList.add('cheer')"),
  'big-hit crowd cheer wired');
check(html.includes('STADIUM') && html.includes('SLUGGER') && html.includes('lamp-glow'),
  'generic signage + glowing light towers present');
check(!/busch|cardinals|mlb/i.test(html), 'no copyrighted team/league references');
// Modern flip (20261217a): soft crowd, LED/glass boards, depth — no retro pixels/bunting.
check(html.includes('filter="url(#soft)"') && html.includes('<ellipse cx="') ,
  'soft blurred crowd silhouettes present');
check(html.includes('ledBoard') && html.includes('url(#ledG)') && html.includes('BALL FLIGHT LIVE'),
  'glass LED ribbon boards present');
check(html.includes('skyline') && html.includes('url(#vignette)') && html.includes('url(#beamG)'),
  'skyline depth + vignette + light haze present');
check(!html.includes('bunting') && !html.includes('buntCols'),
  'retro bunting removed');

// Video-game broadcast look (20261217a): scorebug, players, depth layers.
check(html.includes('id="scorebug"') && html.includes('id="bug-main"'), 'broadcast scorebug present');
check(inlineJs.includes('function updateBug(msg)') && inlineJs.includes('updateBug(msg);'), 'scorebug wired to swing pushes');
check(html.includes('sideStand') && html.includes('suites') && html.includes('crowdTex'), 'side stands + suites + crowd texture present');
check(html.includes('var players') && html.includes('netTex'), 'players + backstop netting present');
check(html.includes('id="ball-shadow"') && html.includes('id="trail-glow"') && html.includes('cameraPush'), 'ball shadow + trail glow + camera push present');
check(html.includes('grassTex') && html.includes('dirtTex') && html.includes('wall3d'), 'field textures + 3D wall present');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
