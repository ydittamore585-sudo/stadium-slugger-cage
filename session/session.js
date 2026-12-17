/**
 * Stadium Slugger — Cage Edition: Session Recorder + Swing Analyzer.
 *
 * Loads the validated cage calibration profile, records the session via
 * MediaRecorder, auto-detects swings from motion energy, tracks the ball
 * post-contact, and computes per-swing metrics in imperial units.
 *
 * Units: math core stays metric (meters). UI boundary converts to
 * imperial (1 ft = 0.3048 m exactly). All user-facing numbers are
 * feet, mph, degrees.
 *
 * Honesty: if the ball track fails quality gates, the swing is logged
 * as "no track" — never a fabricated number.
 */
(function () {
"use strict";

/* ------------------------------------------------------------------ */
/* Validated calibration profile (embedded for offline cage use).      */
/* Source: cage-calibration-profile-validated.json, 2026-09-17.        */
/* Camera: 4 ft high, ~6 ft behind plate, ~6.5 ft toward 1st base.     */
/* ------------------------------------------------------------------ */
var PROFILE = {
  homography: {
    imageToGround: [
      [0.004914287302388143, 0.018420795950945958, -16.08360332080008],
      [-0.007497504306005231, 0.015441288766461855, -3.029988240288624],
      [-0.0011574761337856312, -0.004265839813953498, 1]
    ]
  },
  camera: { heightM: 1.2192, distanceBehindPlateM: 1.8288, sideOffsetM: 1.9812 },
  heightScale: { pxPerM: 177.85 }, // mean of 173.73 / 181.97 samples
  verified: true,
  label: "calibrated"
};

// Camera center in world meters: x behind plate (-), y toward 1st (+), z up.
var CAM = {
  x: -PROFILE.camera.distanceBehindPlateM,
  y:  PROFILE.camera.sideOffsetM,
  z:  PROFILE.camera.heightM
};

var FT_PER_M = 1 / 0.3048;   // 3.28084
var MPH_PER_MPS = 2.23694;

/* ------------------------------------------------------------------ */
/* 3D math: image (u,v) + assumed height z -> world (x,y,z).           */
/* Ray from camera center through the ground-projected point.          */
/* ------------------------------------------------------------------ */
function imageToWorld(u, v, zAssumedM) {
  // Prefer the live phone calibration (tap-calibrated on this session's feed)
  // over the built-in profile. Falls back to PROFILE when no live calibration
  // has been applied yet. Both are 3x3 nested arrays, meters.
  var H = activeHomography().H;
  if (!H) return null;
  var g = CageCalibration.applyH
    ? CageCalibration.applyH(H, u, v)
    : applyH(H, u, v);
  if (!g) return null;
  var xg0 = g[0], yg0 = g[1];
  // Ray: C + t*(G0 - C), solve for z(t) = zAssumedM.
  var t = (CAM.z - zAssumedM) / CAM.z;
  if (!isFinite(t)) return null;
  return {
    x: CAM.x + t * (xg0 - CAM.x),
    y: CAM.y + t * (yg0 - CAM.y),
    z: zAssumedM
  };
}

// Local fallback if CageCalibration.applyH is unavailable.
function applyH(H, u, v) {
  var w = H[2][0]*u + H[2][1]*v + H[2][2];
  if (!isFinite(w) || Math.abs(w) < 1e-12) return null;
  return [
    (H[0][0]*u + H[0][1]*v + H[0][2]) / w,
    (H[1][0]*u + H[1][1]*v + H[1][2]) / w
  ];
}

/* ------------------------------------------------------------------ */
/* DOM                                                                 */
/* ------------------------------------------------------------------ */
var video = document.getElementById("cam");
var overlay = document.getElementById("overlay");
var octx = overlay.getContext("2d");
// Camera-live check — HONEST (2026-12-10: the old check only proved a
// stream was attached and metadata had loaded, so the page said
// "Camera live" while the user saw a black preview and the detector saw
// zero motion — Yancy's Dec 10 export: cameraLive true, 0 detections,
// 0 swings. His laptop photo showed why: getUserMedia had handed us the
// "GoPro Webcam" virtual camera, which serves its splash screen as a
// track with metadata but sends no frames — the detector was watching a
// still logo. A camera counts as live only when frames are actually
// playing AND changing: the video must not be paused, the track must be
// live and unmuted, and the frame watchdog must not have flagged the
// feed frozen. Never report live without a visible frame.)
var feedWatch = { lastHash: null, lastChangeMs: 0, frozen: false, proven: false };
var FEED_FROZEN_MS = 3000; // no pixel change for 3 s = frozen feed
function cameraLive() {
  if (!video.srcObject || video.readyState < 2) return false;
  if (video.paused || !video.videoWidth) return false;
  try {
    var t = state.stream && state.stream.getVideoTracks()[0];
    if (t && (t.readyState !== "live" || t.muted)) return false;
  } catch (e) {}
  if (feedWatch.frozen) return false;
  return true;
}
// The video element must be PLAYING, not just loaded: no play() call
// ever existed here — playback relied on the autoplay attribute, which
// silently doesn't fire (background tab at load, Android quirks),
// leaving a black preview that still passed the old cameraLive() check.
function playVideo() {
  try {
    var p = video.play();
    if (p && p.catch) p.catch(function () { /* tap-to-play banner covers it */ });
  } catch (e) {}
}
// One place that recomputes the plain-words status pill from the real
// state — called on every transition and throttled from the loop, so the
// pill can never go stale the way the old one-shot strings did.
function refreshStatusText() {
  if (!statusEl) return;
  var text;
  if (state.recording && feedWatch.frozen) {
    // Recording but nothing can be detected — say so instead of keeping
    // a healthy "Recording" pill over a dead feed.
    text = "● Recording — no video! Check the camera";
  } else if (state.recording) {
    var mc = state.mode === "pitching" ? state.pitchCount : state.swingCount;
    var noun = state.mode === "pitching" ? (mc === 1 ? "pitch" : "pitches")
                                        : (mc === 1 ? "swing" : "swings");
    text = "● Recording — " + mc + " " + noun;
  } else if (feedWatch.frozen) {
    text = "No video — check the camera";
  } else if (cameraLive() && autoStartArmed()) {
    // The session is about to start itself — no tap needed.
    text = "Camera on — starting session…";
  } else if (cameraLive()) {
    text = "Camera on — tap Start Session";
  } else if (video.srcObject) {
    text = "Camera not showing — tap the video";
  } else {
    text = "Camera off — allow camera access";
  }
  if (statusEl.textContent !== text) {
    statusEl.textContent = text;
    statusEl.className = "status " + (state.recording ? "recording" : "idle");
  }
}
// On-screen truth about the preview, in plain words, on the video
// itself — so a kid sees the camera state where the picture should be.
var feedBannerEl = null;
function updateFeedBanner() {
  if (!feedBannerEl) feedBannerEl = document.getElementById("feed-state");
  if (!feedBannerEl) return;
  var show = "";
  if (!video.srcObject) show = "Camera off — allow camera access to see the picture";
  else if (feedWatch.frozen) show = "No video frames — check the camera is on and plugged in, then tap the video";
  else if (video.paused) show = "Camera paused — tap the video to start it";
  feedBannerEl.textContent = show;
  feedBannerEl.classList.toggle("hidden", !show);
}
function refreshCameraUI() {
  refreshStatusText();
  updateFeedBanner();
}
// Frame watchdog: the loop already draws every frame into the proc
// canvas for motion detection — if those pixels stop changing for 3 s
// while a stream is attached, the feed is frozen (paused video, dead
// track, stuck remote stream), not live. Pure except for the banner /
// status side effects on transitions, so it stays unit-testable.
function feedWatchdogTick(hash, nowMs) {
  if (feedWatch.lastHash === null) {
    // First frame of a stream: nothing to compare against yet — the feed
    // has not PROVEN it is flowing. A frozen GoPro splash also produces
    // a first frame, so proof needs a second, different hash (below).
    feedWatch.lastHash = hash;
    feedWatch.lastChangeMs = nowMs;
    return false;
  }
  if (hash !== feedWatch.lastHash) {
    feedWatch.lastHash = hash;
    feedWatch.lastChangeMs = nowMs;
    // Pixels actually changed: the feed is flowing, not a still picture.
    // This is what the auto-start gate waits for.
    feedWatch.proven = true;
    if (feedWatch.frozen) {
      feedWatch.frozen = false;
      refreshCameraUI();
    }
    return false;
  }
  if (!feedWatch.frozen && nowMs - feedWatch.lastChangeMs > FEED_FROZEN_MS) {
    feedWatch.frozen = true;
    refreshCameraUI();
    return true;
  }
  return feedWatch.frozen;
}
// A new stream must prove flow from scratch: the GoPro splash is a
// different still picture from the last stream's last frame, and the
// auto-start gate must never inherit proof from a dead stream.
function resetFeedWatch() {
  feedWatch.lastHash = null;
  feedWatch.lastChangeMs = 0;
  feedWatch.frozen = false;
  feedWatch.proven = false;
}
var btnStart = document.getElementById("btn-start");
var btnStop = document.getElementById("btn-stop");
var btnMark = document.getElementById("btn-mark");
if (btnMark) btnMark.addEventListener("click", function () {
  if (cameraLive()) markSwingManual();
});
// CageCast TV display — App ID from localStorage (set after Cast SDK registration)
var btnCast = document.getElementById("btn-cast");
if (window.CageCast && btnCast) {
  var castAppId = null;
  try { castAppId = localStorage.getItem('cagecast_app_id'); } catch (e) {}
  CageCast.init({
    appId: castAppId || '62FE612A',
    button: btnCast,
    onStateChange: function(connected) {
      if (connected) pushModeToTv();
    }
  });
}
var btnDownload = document.getElementById("btn-download");
var statusEl = document.getElementById("session-status");
var swingLogEl = document.getElementById("swing-log");
var profileInfoEl = document.getElementById("profile-info");

var mSwings = document.getElementById("m-swings");
var mEV = document.getElementById("m-ev");
var mLA = document.getElementById("m-la");
var mRec = document.getElementById("m-rec");

// Footer build tag + Refresh, owned SOLELY by this module (2026-09-26).
// Derived from this script's own ?v= cache-buster, so the tag can't drift
// from the bundle actually running. (cast.js used to stamp the footer from
// its own ?v= — the tag lied whenever session.js shipped without a cast.js
// change. cast.js no longer touches the footer or the Refresh button.)
var SESSION_BUILD = (function () {
  try {
    var s = (document.currentScript && document.currentScript.src) || "";
    var m = s.match(/[?&]v=([0-9A-Za-z]+)/);
    return m ? m[1] : "dev";
  } catch (e) { return "dev"; }
})();
document.addEventListener("DOMContentLoaded", function () {
  var t = document.getElementById("build-tag");
  if (t) {
    t.textContent = "build " + SESSION_BUILD;
    // The tag is a link: tapping it loads the newest build fresh from the
    // server (cache-busting query), no tab-closing needed.
    try { t.href = location.pathname + "?fresh=" + Date.now(); } catch (e) {}
  }
  var tt = document.getElementById("build-tag-top");
  if (tt) tt.textContent = "build " + SESSION_BUILD;
  var rb = document.getElementById("btn-refresh");
  if (rb) rb.addEventListener("click", function () {
    // Cache-busting reload: no tab-closing needed, and the build tag
    // afterwards proves the newest deploy is what's actually running.
    location.replace(location.pathname + "?fresh=" + Date.now());
  });
});

/* ------------------------------------------------------------------ */
/* Session state                                                       */
/* ------------------------------------------------------------------ */
var state = {
  recording: false,
  mediaRecorder: null,
  recordedChunks: [],
  sessionStart: 0,
  // Hitting / Pitching modes (2026-12-16): separate logs and counts.
  // Switching modes never clears the other mode's log.
  mode: "hitting", // restored from localStorage just below
  swings: [],
  swingCount: 0,
  pitches: [],
  pitchCount: 0,
  lastSpeed: { hitting: null, pitching: null },
  lastLA: null,
  stream: null,
  // Step 9: stream-lifecycle forensics.
  streamGaps: [],   // [{startSec, endSec}] — the inbound feed was dead
  streamOK: true,   // false while the phone track is muted/disconnected
  gapStart: 0,      // session-seconds when the current gap began
  clipMime: null    // MIME string chosen for the clip recorder
};

/* Hitting / Pitching modes. Pure helpers first (unit-tested verbatim):
   labels, entry timestamps, nearest-entry radar attach, swing gating. */
var MODE_KEY = "cage.mode";
function normalizeMode(m) { return m === "pitching" ? "pitching" : "hitting"; }
function loadModePref() {
  try { return normalizeMode(localStorage.getItem(MODE_KEY)); }
  catch (e) { return "hitting"; }
}
function modeLabels(mode) {
  return normalizeMode(mode) === "pitching"
    ? { count: "Pitches", speed: "Last Pitch", log: "Pitch Log",
        empty: "No pitches yet. Throw one.", kind: "Pitch" }
    : { count: "Swings", speed: "Last EV", log: "Swing Log",
        empty: "No swings yet. Take a cut.", kind: "Swing" };
}
function entryTimeMs(entry) {
  if (!entry) return NaN;
  if (typeof entry.atMs === "number") return entry.atMs;
  return Date.parse(entry.time);
}
function findNearestEntry(entries, atMs, windowMs) {
  var best = null, bestDt = windowMs;
  (entries || []).forEach(function (e) {
    var dt = Math.abs(entryTimeMs(e) - atMs);
    if (isFinite(dt) && dt < bestDt) { bestDt = dt; best = e; }
  });
  return best;
}
function shouldLogSwing(mode) { return normalizeMode(mode) === "hitting"; }
function modeCount(mode) {
  return normalizeMode(mode) === "pitching" ? state.pitchCount : state.swingCount;
}
function modeEntries(mode) {
  return normalizeMode(mode) === "pitching" ? state.pitches : state.swings;
}
function lastModeSpeed(mode) {
  mode = normalizeMode(mode);
  if (state.lastSpeed[mode] != null) return state.lastSpeed[mode];
  var entries = modeEntries(mode);
  for (var i = entries.length - 1; i >= 0; i--) {
    var e = entries[i];
    if (typeof e.radarMph === "number") return e.radarMph;
    if (typeof e.mph === "number") return e.mph;
    if (e.result && e.result.tracked) return e.result.exitVeloMph;
  }
  return null;
}
// TV shows the current mode, its count, and its last measured speed.
// No speed yet = reset (zeroes TV) then session, so the mode label and
// a clean count are what the cage sees after a switch or a clear.
function pushModeToTv() {
  if (!window.CageCast || !CageCast.isConnected()) return;
  var mode = state.mode, speed = lastModeSpeed(mode);
  if (speed == null) {
    CageCast.reset(mode);
  } else {
    CageCast.swing({
      n: modeCount(mode), count: modeCount(mode), mode: mode, exitVeloMph: speed,
      launchAngleDeg: mode === "hitting" ? state.lastLA : null,
      flight: null,
      at: new Date().toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})
    });
  }
  CageCast.session(cameraLive() ? 'live' : 'idle',
    mode === "pitching" ? 'Pitching' : 'Hitting', mode, modeCount(mode));
}
function updateModeUI() {
  var labels = modeLabels(state.mode);
  var bh = document.getElementById("mode-hitting");
  var bp = document.getElementById("mode-pitching");
  if (bh) bh.classList.toggle("active", state.mode === "hitting");
  if (bp) bp.classList.toggle("active", state.mode === "pitching");
  var cl = document.getElementById("m-count-label");
  if (cl) cl.textContent = labels.count;
  var sl = document.getElementById("m-speed-label");
  if (sl) sl.textContent = labels.speed;
  var lt = document.getElementById("log-title");
  if (lt) lt.textContent = labels.log;
  mSwings.textContent = modeCount(state.mode);
  var speed = lastModeSpeed(state.mode);
  mEV.textContent = speed == null ? "—" : Math.round(speed) + " mph";
  mLA.textContent = state.mode === "hitting" ? fmtLA(state.lastLA, 0) : "—";
  var laWrap = document.getElementById("m-la-wrap");
  if (laWrap) laWrap.style.display = state.mode === "hitting" ? "" : "none";
  // Manual swing mark only makes sense hitting; pitch entries come
  // from the radar itself.
  if (btnMark) btnMark.classList.toggle("hidden",
    !(state.recording && state.mode === "hitting"));
  renderLog();
  refreshStatusText();
}
function setMode(mode) {
  mode = normalizeMode(mode);
  if (mode === state.mode) { updateModeUI(); return; }
  state.mode = mode;
  try { localStorage.setItem(MODE_KEY, mode); } catch (e) {}
  updateModeUI();
  pushModeToTv();
}
state.mode = loadModePref();
(function () {
  var bh = document.getElementById("mode-hitting");
  var bp = document.getElementById("mode-pitching");
  if (bh) bh.addEventListener("click", function () { setMode("hitting"); });
  if (bp) bp.addEventListener("click", function () { setMode("pitching"); });
})();

// Processing canvas (downscaled for speed).
var proc = document.createElement("canvas");
var pctx = proc.getContext("2d", { willReadFrequently: true });
var PROC_W = 320, PROC_H = 180;
proc.width = PROC_W; proc.height = PROC_H;

// Motion detection state.
var prevFrame = null;
var swingCooldownUntil = 0;
var COOLDOWN_MS = 3000; // min ms between logged swings (debounce double-triggers)
var pendingSwing = null; // { t0, ballTrack: [] }
var wakeLock = null;

profileInfoEl.textContent =
  "Profile: " + PROFILE.label + " (verified=" + PROFILE.verified + "), " +
  "camera 4 ft high / 6 ft behind plate / 6.5 ft toward 1st base. " +
  "Reprojection 1.54 px mean. " +
  "Place the camera in the calibrated spot before starting.";

/* ------------------------------------------------------------------ */
/* Camera                                                              */
/* ------------------------------------------------------------------ */
/* Camera picker: enumerate this device's cameras, remember the choice in
   localStorage, and allow switching mid-session. The detector loop and
   ball tracker read the live `video` element, so they follow the swap;
   the clip ring restarts itself on the new stream via ensureClipRing. */
var CAM_DEVICE_KEY = "cage.cameraDeviceId";

function savedCameraDeviceId() {
  try { return localStorage.getItem(CAM_DEVICE_KEY) || ""; } catch (e) { return ""; }
}
function saveCameraDeviceId(id) {
  try {
    if (id) localStorage.setItem(CAM_DEVICE_KEY, id);
    else localStorage.removeItem(CAM_DEVICE_KEY);
  } catch (e) {}
}
function activeCameraDeviceId() {
  try {
    var t = state.stream && state.stream.getVideoTracks()[0];
    var s = t && t.getSettings();
    return (s && s.deviceId) || "";
  } catch (e) { return ""; }
}

function initCamera(deviceId) {
  var id = (deviceId === undefined) ? savedCameraDeviceId() : deviceId;
  var constraints = {
    video: {
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 }
    },
    audio: false
  };
  if (id) constraints.video.deviceId = { exact: id };
  else constraints.video.facingMode = "environment";
  return navigator.mediaDevices.getUserMedia(constraints).then(attachLocalStream, function (err) {
    // Saved camera vanished (unplugged)? Forget it and try the default once.
    if (id) {
      saveCameraDeviceId("");
      return initCamera("");
    }
    throw err;
  });
}

// Watchdog: if every track of the CURRENT stream ends (unplugged camera,
// phone disconnect, OS sleep), stop the clip ring — a MediaRecorder on
// dead tracks burns battery/CPU for zero bytes. Stream switches stop
// their old tracks deliberately, but by the time those ended events fire
// state.stream already points at the new stream (or null), so this only
// ever stops the ring for the current stream going dark.
function watchStreamEnded(stream) {
  if (!stream || !stream.getTracks) return;
  try {
    stream.getTracks().forEach(function (tr) {
      tr.addEventListener("ended", function () {
        if (state.stream !== stream) return;
        var live = false;
        try {
          var ts = stream.getTracks();
          for (var i = 0; i < ts.length; i++) {
            if (ts[i].readyState === "live") { live = true; break; }
          }
        } catch (e) {}
        if (!live) stopClipRing();
      });
    });
  } catch (e) {}
}

function attachLocalStream(stream) {
  state.stream = stream;
  resetFeedWatch(); // this stream must prove flow from scratch
  watchStreamEnded(stream);
  video.srcObject = stream;
  return new Promise(function (resolve) {
    var settled = false;
    function done() {
      if (settled) return;
      settled = true;
      overlay.width = video.videoWidth || 1280;
      overlay.height = video.videoHeight || 720;
      // Start playback explicitly — autoplay alone silently doesn't fire
      // sometimes, and a paused video still passed the old live check.
      playVideo();
      refreshCameraUI();
      // The clip ring starts when the camera goes live — not only when
      // Save is pressed — so manual "Save video" has buffered chunks.
      // (2026-09-26: cold recorder errored "no data yet" on a live camera.)
      ensureClipRing();
      resolve();
    }
    video.onloadedmetadata = done;
    if (video.readyState >= 1) done(); // swap path: metadata may already be present
  });
}

function listCameras() {
  var sel = document.getElementById("camera-select");
  if (!sel || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  var want = savedCameraDeviceId() || activeCameraDeviceId();
  navigator.mediaDevices.enumerateDevices().then(function (devs) {
    var cams = devs.filter(function (d) { return d.kind === "videoinput"; });
    var prev = sel.value;
    sel.innerHTML = "";
    if (!cams.length) {
      var o0 = document.createElement("option");
      o0.value = "";
      o0.textContent = "No cameras found";
      sel.appendChild(o0);
      return;
    }
    cams.forEach(function (d, i) {
      var o = document.createElement("option");
      o.value = d.deviceId;
      o.textContent = d.label || ("Camera " + (i + 1));
      sel.appendChild(o);
    });
    var pick = "";
    for (var i = 0; i < cams.length; i++) {
      if (cams[i].deviceId === want) { pick = want; break; }
    }
    sel.value = pick || prev;
    if (!sel.value && cams.length) sel.value = cams[0].deviceId;
  }).catch(function () {});
}

function switchLocalCamera(deviceId) {
  if (remoteMode || !deviceId || deviceId === activeCameraDeviceId()) return;
  saveCameraDeviceId(deviceId);
  if (state.stream) {
    try { state.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
  }
  state.stream = null;
  statusEl.textContent = "Switching camera…";
  btnStart.disabled = true;
  initCamera(deviceId).then(function () {
    btnStart.disabled = false;
    refreshStatusText();
    ensureLoop();
    listCameras();
  }).catch(function () {
    statusEl.textContent = "Couldn't open that camera — pick another.";
    btnStart.disabled = false;
  });
}

/* ------------------------------------------------------------------ */
/* Motion detection → swing trigger                                    */
/* ------------------------------------------------------------------ */
// A swing is big, fast, SUSTAINED motion — not a one-frame shimmer.
// Per frame we measure, inside the swing ROI:
//   hotFrac    fraction of sampled pixels whose luma changed hard
//   biasRatio  |sum of signed diffs| / sum of |diffs|
//              (~1 = the whole frame got brighter/darker = auto-exposure,
//              not a swing)
// A swing needs hotFrac above the sensitivity threshold for several
// frames in a row; then the scene must go quiet before re-arming, so one
// long motion can't log a burst of phantom swings.
// The trigger ROI covers the full cage width: the batter's position in
// the frame moves with the phone mount, and a hardcoded box in the middle
// of the frame silently misses real swings (30+ unlogged) while firing on
// irrelevant motion elsewhere. Thresholds are scaled for the larger area
// (hotFrac is a fraction of ROI pixels).
var SWING_ROI = { x: 0, y: 0.25, w: 1.0, h: 0.55 };
var HOT_PX_DIFF = 14;        // |luma diff| for a pixel to count as moving hard
var BIAS_REJECT = 0.6;       // biasRatio above this = exposure shift: ignore
var SENS_LEVELS = {
  calm:      { spikeMin: 0.055, promMin: 0.040, riseMin: 0.030 },
  normal:    { spikeMin: 0.035, promMin: 0.025, riseMin: 0.020 },
  sensitive: { spikeMin: 0.020, promMin: 0.015, riseMin: 0.012 }
};
var motionLevel = "normal";
// 2026-10-05: restore across refreshes — a refresh used to reset the
// dropdown to Normal (bit sessions 50-51 that morning; they ran on Normal
// instead of the intended Sensitive). localStorage is the established
// pattern here (camera/mic/cast IDs all persist this way).
try {
  var _ml = localStorage.getItem("ssc-motion-sens");
  if (_ml && (_ml in SENS_LEVELS)) motionLevel = _ml;
} catch (e) {}
var swingDetector = null; // created in startSession/reset
var pendingSpike = null;  // {spike, ballTrackPromise} — awaiting validation
var lastHotFrac = 0; // latest motion reading, for manual-mark detector snapshots
var motionSeed = null; // {x, y (0-1 frame-normalized), t} — freshest motion centroid

function createDetector() {
  var s = SENS_LEVELS[motionLevel] || SENS_LEVELS.normal;
  swingDetector = createSwingDetector({
    spikeMin: s.spikeMin, promMin: s.promMin, riseMin: s.riseMin,
    riseFrames: 3, preMs: 1000, postMs: 600, jumpMax: 0.20, cooldownMs: 3000
  });
  pendingSpike = null;
}

function frameMotion() {
  pctx.drawImage(video, 0, 0, PROC_W, PROC_H);
  var img = pctx.getImageData(0, 0, PROC_W, PROC_H);
  var d = img.data;
  var rx = Math.floor(SWING_ROI.x * PROC_W),
      ry = Math.floor(SWING_ROI.y * PROC_H),
      rw = Math.floor(SWING_ROI.w * PROC_W),
      rh = Math.floor(SWING_ROI.h * PROC_H);
  var hot = 0, total = 0, energy = 0, signed = 0;
  var hotSumX = 0, hotSumY = 0; // centroid of hot pixels (Step 4: seed the ball search)
  if (prevFrame) {
    for (var y = ry; y < ry + rh; y += 2) {
      for (var x = rx; x < rx + rw; x += 2) {
        var i = (y * PROC_W + x) * 4;
        // Luma approx from RGB.
        var luma = (d[i] * 3 + d[i+1] * 6 + d[i+2]) / 10;
        var pluma = (prevFrame[i] * 3 + prevFrame[i+1] * 6 + prevFrame[i+2]) / 10;
        var diff = luma - pluma;
        var ad = diff < 0 ? -diff : diff;
        energy += ad;
        signed += diff;
        total++;
        if (ad > HOT_PX_DIFF) { hot++; hotSumX += x; hotSumY += y; }
      }
    }
  }
  prevFrame = new Uint8ClampedArray(d);
  return {
    hotFrac: total ? hot / total : 0,
    biasRatio: energy > 0 ? Math.abs(signed) / energy : 0,
    // Centroid of motion in PROC-space px, or null when nothing is hot.
    hotX: hot ? hotSumX / hot : null,
    hotY: hot ? hotSumY / hot : null,
    // Sampled pixel checksum of this frame — the feed watchdog uses it
    // to prove frames are actually changing (a paused video draws the
    // same pixels forever and hashes identically).
    hash: frameHash(img)
  };
}

/* ------------------------------------------------------------------ */
/* Ball tracking (post-swing).                                         */
/* Looks for a small bright blob moving away from the plate region.    */
/* ------------------------------------------------------------------ */
var BALL_TRACK_FRAMES = 24;      // unique frames (~0.8 s at 30 fps of ball flight)
var BALL_TRACK_TIMEOUT_MS = 3000;

// Cheap duplicate-frame detector: the phone stream often runs below
// 30 fps, and three-frame differencing on duplicate frames sees zero
// motion — which silently kills the ball search. Sampled luma checksum.
function frameHash(img) {
  var d = img.data, h = 0;
  var step = Math.max(4, Math.floor(d.length / 256 / 4) * 4);
  for (var i = 0; i < d.length; i += step) h = (h * 31 + d[i]) | 0;
  return h;
}

function trackBall(seed, diag) {
  // Capture UNIQUE frames for up to ~0.8 s of real ball flight.
  // requestVideoFrameCallback grabs on actual new presented frames;
  // the setTimeout fallback skips duplicates via frameHash.
  // diag (optional): filled by detectBallTrail with per-swing forensics.
  var cap = document.createElement("canvas");
  cap.width = video.videoWidth; cap.height = video.videoHeight;
  var cctx = cap.getContext("2d", { willReadFrequently: true });
  var frames = [], times = [];
  return new Promise(function (resolve) {
    var t0 = performance.now(), done = false;
    var lastHash = 0, haveHash = false, frozen = 0;
    function finish() {
      if (done) return;
      done = true;
      // Contact seed in pixels for the trajectory fitter's position anchor
      // (the motion centroid at crack time ≈ the contact point).
      if (seed) diag.contactSeedPx = { u: seed.x * cap.width, v: seed.y * cap.height };
      diag.frameW = cap.width; diag.frameH = cap.height;
      var trail = detectBallTrail(frames, cap.width, cap.height, seed, times, diag);
      // Tee fallback (2026-12-16): standard trail needs >=5 points; off a
      // tee only 3-4 post-contact positions may exist. Always run the
      // relaxed tee search on the same crack-triggered frames so the
      // radar-constrained LA estimator (and ⚾ diagnostics) have it.
      try {
        diag.teeTrail = (typeof detectTeeTrail === "function")
          ? detectTeeTrail(frames, cap.width, cap.height, seed, times, diag)
          : null;
      } catch (e) { diag.teeTrail = null; diag.teeFailReason = "tee: search error"; }
      resolve(trail);
    }
    // Watchdog: rVFC stops firing if the stream freezes, so the timeout
    // must not depend on grab() being called again.
    setTimeout(finish, BALL_TRACK_TIMEOUT_MS);
    function grab() {
      if (done) return;
      cctx.drawImage(video, 0, 0, cap.width, cap.height);
      var img = cctx.getImageData(0, 0, cap.width, cap.height);
      var h = frameHash(img);
      if (!haveHash || h !== lastHash) {
        haveHash = true; lastHash = h; frozen = 0;
        frames.push(img);
        times.push((performance.now() - t0) / 1000);
      } else if (++frozen > 60) { finish(); return; } // stream frozen mid-track
      if (frames.length >= BALL_TRACK_FRAMES) { finish(); return; }
      if (typeof video.requestVideoFrameCallback === "function") video.requestVideoFrameCallback(function () { grab(); });
      else setTimeout(grab, 34);
    }
    grab();
  });
}

/* detectBallTrail + streak detector live in ball-detect.js (loaded before
   this script); the trail format is unchanged. */

/* ------------------------------------------------------------------ */
/* Small linear algebra for the trajectory fits.                       */
/* ------------------------------------------------------------------ */
function invert3(m) {
  var a = m[0][0], b = m[0][1], c = m[0][2];
  var d = m[1][0], e = m[1][1], f = m[1][2];
  var g = m[2][0], h = m[2][1], i = m[2][2];
  var A = e*i - f*h, B = f*g - d*i, C = d*h - e*g;
  var det = a*A + b*B + c*C;
  if (!isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [
    [A / det, (c*h - b*i) / det, (b*f - c*e) / det],
    [B / det, (a*i - c*g) / det, (c*d - a*f) / det],
    [C / det, (b*g - a*h) / det, (a*e - b*d) / det]
  ];
}

// General NxN linear solve: Gaussian elimination with partial pivoting.
// Null when singular.
function solveN(M, rhs) {
  var n = rhs.length;
  var A = M.map(function (row) { return row.slice(); });
  var x = rhs.slice();
  for (var col = 0; col < n; col++) {
    var piv = col;
    for (var r = col + 1; r < n; r++) {
      if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    }
    if (Math.abs(A[piv][col]) < 1e-12) return null;
    if (piv !== col) {
      var t = A[col]; A[col] = A[piv]; A[piv] = t;
      var tx = x[col]; x[col] = x[piv]; x[piv] = tx;
    }
    for (var r2 = col + 1; r2 < n; r2++) {
      var f = A[r2][col] / A[col][col];
      for (var c2 = col; c2 < n; c2++) A[r2][c2] -= f * A[col][c2];
      x[r2] -= f * x[col];
    }
  }
  var out = new Array(n);
  for (var i = n - 1; i >= 0; i--) {
    var s = x[i];
    for (var j = i + 1; j < n; j++) s -= A[i][j] * out[j];
    if (Math.abs(A[i][i]) < 1e-12) return null;
    out[i] = s / A[i][i];
  }
  return out;
}

// 3x3 linear solve (Gaussian elimination, partial pivoting). Null if singular.
function solve3(M, rhs) {
  return solveN(M, rhs);
}

// Ballistic fit: p(t) = p0 + v0*t - 0.5*g*t^2 in z, Levenberg-Marquardt
// over the 6 params [x0,y0,z0,vx,vy,vz] minimizing reprojection error in px.
// Exact perspective handling — no per-frame height assumption, no
// image-space polynomial approximation.
// Init (2026-09-26 fix): grid search over (speed, launch, ground azimuth)
// from the contact-seed anchor, NOT a linear fit through per-point
// unprojections at contact height. The old init unprojected EVERY trail
// point at CONTACT_HEIGHT_M; the cage camera sits 4 ft high, so any ball
// with positive launch is above the camera within 1-2 frames and that init
// produced garbage (reproduced vx=-164 m/s, wrong sign, 20x magnitude),
// from which raw Gauss-Newton diverged on 100% of field trails
// ("normal equations singular"). The 6-param perspective model itself is
// identifiable — LM from the grid winner recovers 20.5 mph vs 20.1 truth
// at 0.33 px RMSE on the 9 m/s @ 20 deg forensics case.
// Returns {fit} on success, or {fit: null, stage} naming the rejection
// stage — every null path reports WHERE it died. (2026-09-26 forensics:
// seven swings all reported "trajectory fit failed" with no detail,
// costing a whole cage session. Never return a bare null again.)
// NOTE: v0 is the velocity at the FIRST TRAIL POINT (~1 frame after
// contact); analyzeSwing gravity-corrects vz back to contact time.
// seedPx: contact seed pixel {u,v} (the motion centroid at crack time),
// threaded from trackBall via diag.contactSeedPx; falls back to the first
// trail point when absent.
function ballisticFit(trail, Hh, seedPx) {
  var n = trail.length;
  if (n < 4) return { fit: null, stage: "fewer than 4 points (" + n + ")" }; // 2n equations, 6 unknowns — need margin
  var G = 9.81;
  // Anchor (x0,y0): unproject the contact seed pixel at contact height.
  var ax = trail[0].u, ay = trail[0].v;
  if (seedPx && isFinite(seedPx.u) && isFinite(seedPx.v)) { ax = seedPx.u; ay = seedPx.v; }
  var w0 = imageToWorld(ax, ay, CONTACT_HEIGHT_M);
  if (!w0) return { fit: null, stage: "unproject failed at init" };

  function predict(th, t) {
    return worldToImage(Hh,
      th[0] + th[3] * t,
      th[1] + th[4] * t,
      th[2] + th[5] * t - 0.5 * G * t * t);
  }
  function sseOf(th) {
    var se = 0;
    for (var k = 0; k < n; k++) {
      var pr = predict(th, trail[k].t - trail[0].t);
      if (!pr) return null;
      var du = pr[0] - trail[k].u, dv = pr[1] - trail[k].v;
      se += du * du + dv * dv;
    }
    return se;
  }

  // Grid init over velocity: speed x launch x ground azimuth (0 = +x,
  // straightaway). The rmse winner starts LM. 1536 starts x <=12 points is
  // trivial compute, and this runs post-swing only.
  var SPEEDS = [6, 10, 14, 18, 24, 30, 36, 42];
  var LAUNCHES = [-15, -5, 5, 15, 25, 35, 45, 55];
  var best = null, bestRmse = Infinity;
  for (var si = 0; si < SPEEDS.length; si++) {
    for (var li = 0; li < LAUNCHES.length; li++) {
      var lr = LAUNCHES[li] * Math.PI / 180;
      var vhz = SPEEDS[si] * Math.cos(lr), vzg = SPEEDS[si] * Math.sin(lr);
      for (var ai = 0; ai < 24; ai++) {
        var ar = ai * (Math.PI / 12);
        var thg = [w0.x, w0.y, CONTACT_HEIGHT_M,
                   vhz * Math.cos(ar), vhz * Math.sin(ar), vzg];
        var se0 = sseOf(thg);
        if (se0 === null || !isFinite(se0)) continue;
        var rmse0 = Math.sqrt(se0 / (2 * n));
        if (rmse0 < bestRmse) { bestRmse = rmse0; best = thg; }
      }
    }
  }
  if (!best) return { fit: null, stage: "grid init found no projectable start" };
  var th = best, sse = sseOf(th);

  // Levenberg-Marquardt: (J^T J + lambda*diag(J^T J)) d = -J^T r.
  // lambda starts 1e-3, /=10 on accept, *=10 on reject; accept when
  // sse2 <= sse. Cap 60 iterations.
  var lambda = 1e-3, iter = 0, converged = false;
  for (iter = 0; iter < 60; iter++) {
    var r = new Array(2 * n);
    var J = [];
    for (var k2 = 0; k2 < 2 * n; k2++) J.push([0, 0, 0, 0, 0, 0]);
    var ok = true, failAt = "";
    for (var k3 = 0; k3 < n; k3++) {
      var t = trail[k3].t - trail[0].t;
      var pr = predict(th, t);
      if (!pr) { ok = false; failAt = "lm iter " + iter + " point " + k3; break; }
      r[2 * k3] = pr[0] - trail[k3].u;
      r[2 * k3 + 1] = pr[1] - trail[k3].v;
      for (var p = 0; p < 6; p++) {
        var h = Math.max(1e-7, Math.abs(th[p]) * 1e-6);
        var th2 = th.slice(); th2[p] += h;
        var pr2 = predict(th2, t);
        if (!pr2) { ok = false; failAt = "lm jacobian iter " + iter + " point " + k3 + " param " + p; break; }
        J[2 * k3][p] = (pr2[0] - pr[0]) / h;
        J[2 * k3 + 1][p] = (pr2[1] - pr[1]) / h;
      }
      if (!ok) break;
    }
    if (!ok) return { fit: null, stage: "projection failed (" + failAt + ")" };
    // Damped normal equations: (J^T J + lambda*diag(J^T J)) d = -J^T r.
    var JTJ = [], JTr = [0, 0, 0, 0, 0, 0];
    for (var a = 0; a < 6; a++) {
      JTJ.push([0, 0, 0, 0, 0, 0]);
      for (var b = 0; b < 6; b++) {
        var s = 0;
        for (var m = 0; m < 2 * n; m++) s += J[m][a] * J[m][b];
        JTJ[a][b] = s;
      }
      var sr = 0;
      for (var m2 = 0; m2 < 2 * n; m2++) sr += J[m2][a] * r[m2];
      JTr[a] = -sr;
    }
    for (var dd = 0; dd < 6; dd++) JTJ[dd][dd] *= (1 + lambda);
    var d = solveN(JTJ, JTr);
    if (!d) return { fit: null, stage: "normal equations singular (iter " + iter + ")" };
    var maxD = 0, dBad = false;
    for (var q = 0; q < 6; q++) {
      if (!isFinite(d[q])) { dBad = true; break; }
      if (Math.abs(d[q]) > maxD) maxD = Math.abs(d[q]);
    }
    if (dBad) return { fit: null, stage: "normal equations singular (iter " + iter + ")" };
    // Convergence BEFORE the improvement test: at the minimum the damped
    // step is ~0, so a strict-improvement test would reject it, crank
    // lambda to 1e12, and falsely report non-convergence.
    if (maxD < 1e-9) { converged = true; break; }
    var thN = th.slice();
    for (var q2 = 0; q2 < 6; q2++) thN[q2] += d[q2];
    var sse2 = sseOf(thN);
    if (sse2 !== null && sse2 <= sse) {
      th = thN; sse = sse2; lambda /= 10;
    } else {
      lambda *= 10;
      if (lambda > 1e12) return { fit: null, stage: "lm failed to converge" };
    }
  }
  if (!converged) return { fit: null, stage: "lm failed to converge" };

  // Plausibility gates — fail closed, never report numbers on violation.
  var spd = Math.sqrt(th[3] * th[3] + th[4] * th[4] + th[5] * th[5]);
  if (!(spd <= 60)) return { fit: null, stage: "implausible fit (speed " + spd.toFixed(1) + " m/s)" };
  if (!(th[2] >= 0 && th[2] <= 3)) return { fit: null, stage: "implausible fit (z0 " + th[2].toFixed(2) + " m)" };
  if (!(Math.abs(th[0]) <= 15 && Math.abs(th[1]) <= 15))
    return { fit: null, stage: "implausible fit (p0 out of cage)" };

  return {
    fit: {
      v0: { x: th[3], y: th[4], z: th[5] },
      p0: { x: th[0], y: th[1], z: th[2] },
      rmsePx: Math.sqrt(sse / (2 * n)),
      iters: iter + 1
    },
    stage: null
  };
}


// Linear least squares: p(t) = b*t + c. Initial-guess workhorse.
function linFit(ts, ps) {
  var n = ts.length;
  if (n < 2) return null;
  var St = 0, Sp = 0, Stt = 0, Stp = 0;
  for (var i = 0; i < n; i++) {
    St += ts[i]; Sp += ps[i]; Stt += ts[i] * ts[i]; Stp += ts[i] * ps[i];
  }
  var denom = n * Stt - St * St;
  if (Math.abs(denom) < 1e-12) return null;
  var b = (n * Stp - St * Sp) / denom;
  var c = (Sp - b * St) / n;
  var se = 0;
  for (var j = 0; j < n; j++) {
    var r = ps[j] - (b * ts[j] + c);
    se += r * r;
  }
  return { a: 0, b: b, c: c, rmse: Math.sqrt(se / n) };
}

/* ------------------------------------------------------------------ */
/* Active calibration: live phone homography preferred, PROFILE fallback.
   Always returns {H, Hinv} as 3x3 nested arrays.                       */
/* ------------------------------------------------------------------ */
function activeHomography() {
  var live = (typeof window !== "undefined" && window.SessionApp &&
              window.SessionApp.phoneCalibration) || null;
  var H = (live && live.H) ? live.H : PROFILE.homography.imageToGround;
  var Hinv = (live && live.Hinv) ? live.Hinv : invert3(H);
  return { H: H, Hinv: Hinv };
}

// Step 12: height scale for the vz noise floor. Prefer the phone
// calibration's bat-measured value (mount-specific) over the baked-in
// laptop-chair number — silently using the chair value at the phone's
// depth is a wrong constant wearing a right-looking label.
function activeHeightScale() {
  try {
    var live = window.SessionApp && window.SessionApp.phoneCalibration;
    var h = live && live.heightScalePxPerM;
    if (isFinite(h) && h > 0) return h;
  } catch (e) {}
  return PROFILE.heightScale.pxPerM;
}

// worldToImage: invert the ray model. World (x,y) at height z (m) -> pixel.
// From imageToWorld: (x,y) = C_xy + t*(G0-C_xy), t=(C.z-z)/C.z,
// so G0 = C_xy + ((x,y)-C_xy)/t, then (u,v) = applyH(Hinv, G0).
function worldToImage(Hh, x, y, z) {
  if (!Hh.Hinv || !isFinite(CAM.z) || Math.abs(CAM.z) < 1e-6) return null;
  var t = (CAM.z - z) / CAM.z;
  if (Math.abs(t) < 1e-6) return null;
  var gx = CAM.x + (x - CAM.x) / t;
  var gy = CAM.y + (y - CAM.y) / t;
  return applyH(Hh.Hinv, gx, gy);
}

/* ------------------------------------------------------------------ */
/* Metrics (imperial out).                                             */
/* ------------------------------------------------------------------ */
var CONTACT_HEIGHT_M = 0.914; // 3 ft assumed contact height
var FIT_RMSE_GATE_PX = 4;     // ballistic fit must explain the trail to 4 px
var VPERP_NOISE_PXPS = 45;    // 1.5 px/frame @ 30 fps: below this, LA is noise
var CONTACT_LAG_S = 1 / 30;   // first trail point lags contact by ~1 frame;
                              // vz is gravity-corrected back to contact time

// Drag projectile from contact height: quadratic drag Cd=0.25, no spin
// lift (spin unknown — backspin would carry further). ESTIMATE for
// display, never a measured landing spot. Null without a real LA.
// 95 mph/28deg -> ~352 ft; 78/25 -> ~249 ft (no-drag would claim 506/318).
function simulateCarryM(exitVeloMph, launchAngleDeg) {
  if (!isFinite(exitVeloMph) || !isFinite(launchAngleDeg) ||
      launchAngleDeg <= 0 || launchAngleDeg > 60) return null;
  var v = exitVeloMph / MPH_PER_MPS, th = launchAngleDeg * Math.PI / 180;
  var vh = v * Math.cos(th), vz = v * Math.sin(th);
  var s = 0, z = CONTACT_HEIGHT_M, t = 0, dt = 0.005;
  var k = 1.2 * 0.25 * 0.0043 / (2 * 0.145); // rho*Cd*A/(2m), per meter
  var pts = [{ s: 0, z: z }];
  while (z > 0 && t < 10) {
    var sp = Math.sqrt(vh * vh + vz * vz);
    vh -= k * sp * vh * dt;
    vz -= (9.81 + k * sp * vz) * dt;
    s += vh * dt; z += vz * dt; t += dt;
    pts.push({ s: s, z: Math.max(0, z) });
  }
  return { rangeM: s, tFlight: t, pts: pts };
}
function projectedRangeFt(exitVeloMph, launchAngleDeg) {
  var sim = simulateCarryM(exitVeloMph, launchAngleDeg);
  if (!sim) return null;
  var rangeFt = sim.rangeM * 3.28084;
  return isFinite(rangeFt) && rangeFt > 0 ? rangeFt : null;
}

/* TV ball-in-play flight plan (2026-12-16, Yancy approved shipping the
   composite). Built ONLY from a real EV + real LA pair (camera-tracked,
   or radar-measured EV with camera LA) — never from EV alone, never in
   Pitching mode. Drag projectile (above); landing is PROJECTED, never a
   measured landing spot, and isEstimate says so.
   sprayDeg: 0 = center, + = pull (left), - = oppo (right) — the
   receiver's field convention is yM + = right field, hence the sign flip.
   Returns the receiver payload {pathM, landingM, distanceFt, durationMs,
   summary, wallLabel, overFence, isEstimate} or null. */
var TV_FENCE_FT = 320; // receiver's wall convention
function buildTvFlight(exitVeloMph, launchAngleDeg, sprayDeg) {
  if (!isFinite(exitVeloMph) || exitVeloMph < 25 || exitVeloMph > 130) return null;
  var spray = isFinite(sprayDeg) ? sprayDeg : 0;
  if (Math.abs(spray) > 60) return null; // foul beyond the poles: no field spot
  var sim = simulateCarryM(exitVeloMph, launchAngleDeg);
  if (!sim) return null;
  var distanceFt = sim.rangeM * 3.28084;
  if (!isFinite(distanceFt) || distanceFt < 20) return null;
  var sp = spray * Math.PI / 180;
  var pathM = [], N = 40;
  for (var i = 0; i <= N; i++) {
    var p = sim.pts[Math.min(sim.pts.length - 1,
      Math.round(i / N * (sim.pts.length - 1)))];
    pathM.push({
      xM: +(p.s * Math.cos(sp)).toFixed(2),
      yM: +(-p.s * Math.sin(sp)).toFixed(2),
      zM: +p.z.toFixed(2)
    });
  }
  var overFence = distanceFt > TV_FENCE_FT && Math.abs(spray) <= 45;
  return {
    pathM: pathM,
    landingM: pathM[N],
    distanceFt: +distanceFt.toFixed(1),
    durationMs: Math.round(sim.tFlight * 1000),
    summary: (spray > 15 ? "pull (left)" : spray < -15 ? "oppo (right)" : "center") +
      " \u00b7 projected (estimate)",
    wallLabel: overFence ? "past the " + TV_FENCE_FT + " ft wall (projected)"
      : "short of the " + TV_FENCE_FT + " ft wall (projected)",
    overFence: overFence,
    isEstimate: true
  };
}

function analyzeSwing(trail, diag) {
  diag = diag || {}; // forensics sink: fitStage / fitRmsePx / fitSpeedMph
  if (!trail) {
    return { tracked: false, reason: "ball not tracked reliably" };
  }
  var n = trail.length;
  if (n < 4) return { tracked: false, reason: "trail too short (" + n + " points)" };

  var Hh = activeHomography();
  if (!Hh.H || !Hh.Hinv) return { tracked: false, reason: "no calibration available" };

  // Joint 3D ballistic fit — the residual is the honest fit quality.
  // The contact seed (motion centroid at crack time, px) anchors the fit's
  // position init; without it the fitter falls back to the first trail point.
  var fr = ballisticFit(trail, Hh, diag.contactSeedPx || null);
  diag.fitStage = fr.stage; // null on success — the named stage is forensics
  if (fr.fit) diag.fitRmsePx = +fr.fit.rmsePx.toFixed(2);
  if (!fr.fit) return { tracked: false, reason: "trajectory fit failed (" + fr.stage + ")" };
  var fit = fr.fit;
  if (fit.rmsePx > FIT_RMSE_GATE_PX) {
    return { tracked: false, reason: "trajectory fit too loose (" + fit.rmsePx.toFixed(1) + " px RMSE)" };
  }

  var vx = fit.v0.x, vy = fit.v0.y;
  // The fit's vz is at the first trail point (~1 frame after contact).
  // Gravity-correct back to contact time for an honest launch angle.
  var vz = fit.v0.z + 9.81 * CONTACT_LAG_S;
  var vHoriz = Math.sqrt(vx * vx + vy * vy);
  if (vHoriz < 3) return { tracked: false, reason: "ball too slow to be a batted ball" };

  // Launch angle: the fitted vz, gated by the centroid noise floor.
  // Below the floor, LA is "insufficient evidence" — never a fake ~0°.
  var launchAngleDeg = null;
  var w0 = imageToWorld(trail[0].u, trail[0].v, CONTACT_HEIGHT_M);
  if (w0) {
    var distBall = Math.sqrt((w0.x - CAM.x) * (w0.x - CAM.x) + (w0.y - CAM.y) * (w0.y - CAM.y));
    var distCalib = Math.sqrt(1.9 * 1.9 + 1.5 * 1.5); // calib sample at ~(1.9,1.5)
    var pxPerM_local = activeHeightScale() * (distCalib / distBall);
    var vzNoise = VPERP_NOISE_PXPS / pxPerM_local; // m/s
    if (Math.abs(vz) >= vzNoise) {
      launchAngleDeg = Math.atan2(vz, vHoriz) * 180 / Math.PI;
    }
  }

  var speedMps = Math.sqrt(vx * vx + vy * vy + vz * vz);
  var exitVeloMph = speedMps * MPH_PER_MPS;
  diag.fitSpeedMph = +exitVeloMph.toFixed(1); // forensics: what the fit claimed
  var sprayDeg = Math.atan2(vy, vx) * 180 / Math.PI; // 0 = straightaway center

  // Sanity gates (fail-closed).
  if (exitVeloMph < 25 || exitVeloMph > 130) {
    return { tracked: false, reason: "exit velo outside plausible range (" + exitVeloMph.toFixed(0) + " mph)" };
  }

  var direction;
  if (sprayDeg > 15) direction = "pull (left)";
  else if (sprayDeg < -15) direction = "oppo (right)";
  else direction = "center";

  return {
    tracked: true,
    exitVeloMph: exitVeloMph,
    launchAngleDeg: launchAngleDeg,
    sprayDeg: sprayDeg,
    direction: direction,
    fitRmsePx: +fit.rmsePx.toFixed(2),
    fitModel: "ballistic-3d",
    note: "uncalibrated estimate — needs radar truth data"
  };
}

/* Tee launch-angle estimate (2026-12-16, Yancy approved). Off a tee the
   standard >=5-point track usually fails: ball still pre-contact, gone
   in a few frames post-contact (live Dec 16: radar EV 43/64 mph, LA —).
   With 3+ post-contact positions (detectTeeTrail) and the radar-measured
   EV as a HARD speed constraint, the remaining unknowns are just launch
   angle, spray, and contact-time offset — grid-searched against the
   calibrated projection from the contact anchor. LA is ESTIMATED from
   camera, never measured; EV stays radar-measured; distance projected.
   Fails closed (named reason, no number) on: <3 points, no/implausible
   radar EV, no anchor, RMSE over gate, a second LA far away fitting
   nearly as well (ambiguous), or uncertainty wider than ±10°. */
function estimateTeeLaunchAngle(trail, diag, radarMph) {
  diag = diag || {};
  function fail(reason) {
    diag.teeEstFailReason = reason;
    return { tracked: false, estimated: false, reason: reason };
  }
  if (!trail || trail.length < 3)
    return fail("tee LA: only " + (trail ? trail.length : 0) + " post-contact points (need 3+)");
  if (!isFinite(radarMph) || radarMph < 25 || radarMph > 115)
    return fail("tee LA: needs radar EV (none/implausible) — camera alone can't fix speed");
  var Hh = activeHomography();
  if (!Hh.H || !Hh.Hinv) return fail("tee LA: no calibration available");
  var seedPx = diag.contactSeedPx || { u: trail[0].u, v: trail[0].v };
  var w0 = imageToWorld(seedPx.u, seedPx.v, CONTACT_HEIGHT_M);
  if (!w0 || Math.abs(w0.x) > 15 || Math.abs(w0.y) > 15)
    return fail("tee LA: contact anchor unprojects outside cage");
  var speed = radarMph / MPH_PER_MPS, G = 9.81;
  var rmseGate = Math.max(4, (diag.frameW || 1280) * 0.006); // ~7.7px @720p
  function rmseFor(laDeg, sprayDeg, tc) {
    var lr = laDeg * Math.PI / 180, sr = sprayDeg * Math.PI / 180;
    var vh = speed * Math.cos(lr);
    var vx = vh * Math.cos(sr), vy = vh * Math.sin(sr), vz = speed * Math.sin(lr);
    var se = 0;
    for (var k = 0; k < trail.length; k++) {
      var age = trail[k].t - tc;
      if (age < 0) return Infinity;
      var pr = worldToImage(Hh, w0.x + vx * age, w0.y + vy * age,
        CONTACT_HEIGHT_M + vz * age - 0.5 * G * age * age);
      if (!pr) return Infinity;
      var du = pr[0] - trail[k].u, dv = pr[1] - trail[k].v;
      se += du * du + dv * dv;
    }
    return Math.sqrt(se / (2 * trail.length));
  }
  // Coarse grid; profile best RMSE per LA (over spray/tc) for ambiguity
  // + uncertainty. Contact up to 4 frames before first point (crack
  // latency), or up to 1 frame after capture start.
  var tFirst = trail[0].t;
  var tcGrid = [];
  for (var ci = -1; ci <= 4; ci++) tcGrid.push(tFirst - ci / 30);
  var best = null, profile = [];
  for (var la = -12; la <= 55; la += 1) {
    var laBest = Infinity;
    for (var sp = -50; sp <= 50; sp += 2) {
      for (var ti = 0; ti < tcGrid.length; ti++) {
        var r = rmseFor(la, sp, tcGrid[ti]);
        if (r < laBest) laBest = r;
        if (!best || r < best.rmse) best = { la: la, spray: sp, tc: tcGrid[ti], rmse: r };
      }
    }
    profile.push({ la: la, rmse: laBest });
  }
  if (!best || !isFinite(best.rmse))
    return fail("tee LA: no projectable fit");
  // Refine around the winner.
  for (var la2 = best.la - 1; la2 <= best.la + 1; la2 += 0.1) {
    for (var sp2 = best.spray - 2; sp2 <= best.spray + 2; sp2 += 0.5) {
      for (var dtc = -1 / 60; dtc <= 1 / 60; dtc += 1 / 240) {
        var r2 = rmseFor(la2, sp2, best.tc + dtc);
        if (r2 < best.rmse) best = { la: la2, spray: sp2, tc: best.tc + dtc, rmse: r2 };
      }
    }
  }
  diag.teeFitRmsePx = +best.rmse.toFixed(2);
  if (best.rmse > rmseGate)
    return fail("tee LA: fit too loose (" + best.rmse.toFixed(1) + "px RMSE, gate " +
      rmseGate.toFixed(1) + ") — points aren't a radar-speed ball");
  // Ambiguity: another LA >=10° away fitting nearly as well.
  var rival = Infinity;
  profile.forEach(function (p) {
    if (Math.abs(p.la - best.la) >= 10 && p.rmse < rival) rival = p.rmse;
  });
  if (rival <= best.rmse + 2 && rival <= rmseGate)
    return fail("tee LA: ambiguous (another angle fits " + rival.toFixed(1) +
      "px vs " + best.rmse.toFixed(1) + "px)");
  // Uncertainty: LA span whose profile RMSE stays within best+1.5px.
  var lo = best.la, hi = best.la;
  profile.forEach(function (p) {
    if (p.rmse <= best.rmse + 1.5) {
      if (p.la < lo) lo = p.la;
      if (p.la > hi) hi = p.la;
    }
  });
  var err = Math.max(2, (hi - lo) / 2);
  if (err > 10)
    return fail("tee LA: too uncertain (±" + err.toFixed(0) + "°)");
  diag.teeEstFailReason = null;
  var direction = best.spray > 15 ? "pull (left)"
    : best.spray < -15 ? "oppo (right)" : "center";
  return {
    tracked: false,
    estimated: true,
    tee: true,
    exitVeloMph: radarMph, // radar-measured, not camera
    launchAngleDeg: +best.la.toFixed(1),
    launchAngleErrDeg: +err.toFixed(1),
    launchAngleBasis: "camera-estimated (tee, radar speed)",
    sprayDeg: +best.spray.toFixed(1),
    direction: direction,
    fitRmsePx: +best.rmse.toFixed(2),
    fitModel: "tee-radar-constrained",
    note: "LA estimated from camera (tee) ±" + err.toFixed(0) +
      "° · EV radar measured · distance projected (estimate)"
  };
}

/* Audible swing feedback: one beep = swing detected, a second higher
   beep = ball tracked with numbers. Lets the batter tune the detector by
   ear without watching the laptop. */
var audioCtx = null, soundOn = true;
function beep(freq, durMs) {
  if (!soundOn) return;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    var t = audioCtx.currentTime;
    var o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = "sine";
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + durMs / 1000);
    o.connect(g); g.connect(audioCtx.destination);
    o.start(t); o.stop(t + durMs / 1000 + 0.05);
  } catch (e) { /* audio is a nicety; never break the session */ }
}
document.getElementById("btn-sound").addEventListener("click", function (ev) {
  soundOn = !soundOn;
  ev.target.textContent = soundOn ? "🔊 Sound on" : "🔇 Sound off";
  if (soundOn) beep(880, 120);
});

// "Download all swings (.zip)": pack every captured swing clip into one
// ZIP and download it with a single user gesture. One gesture, one file —
// the browser's multiple-automatic-downloads policy can never block it.
// (2026-09-26: per-clip auto-downloads were silently blocked while the app
// marked them saved anyway — 45 clips assembled, 0 reached disk. Yancy
// expected this button to hand him his swings; now it does.)
document.getElementById("btn-download-swings").addEventListener("click", function () {
  downloadSwingsZip();
});
function downloadSwingsZip() {
  if (!swingClips.length) {
    setClipError("No swing clips yet — they appear here as swings are detected");
    return;
  }
  var statusEl = document.getElementById("clip-status");
  function status(msg) {
    if (statusEl) { statusEl.textContent = msg; statusEl.className = "clip-status"; }
  }
  var entries = [], i = 0, total = swingClips.length, skipped = 0;
  function readNext() {
    if (i >= total) { buildZip(); return; }
    var c = swingClips[i];
    // A clip with no blob (assembly failed silently) must not kill the
    // whole zip — skip it and keep going. (2026-09-26: one null blob
    // threw inside readAsArrayBuffer and the download never fired.)
    if (!c || !c.blob || typeof c.blob.size !== "number") {
      skipped++; i++; readNext(); return;
    }
    status("Zipping swing " + (i + 1) + "/" + total + "…");
    var rd = new FileReader();
    rd.onload = function () {
      try {
        entries.push({
          name: (typeof clipFileName === "function")
            ? clipFileName(state.sessionStart, c.id)
            : "swing-" + c.id + ".webm",
          data: new Uint8Array(rd.result)
        });
      } catch (e) {
        skipped++;
      }
      i++;
      readNext(); // sequential: never hold more than one unread copy at a time
    };
    rd.onerror = function () {
      skipped++; i++; readNext();
    };
    try {
      rd.readAsArrayBuffer(c.blob);
    } catch (e) {
      skipped++; i++; readNext();
    }
  }
  function buildZip() {
    try {
      if (!entries.length) {
        setClipError("No readable swing clips — " + skipped + " of " + total +
          " couldn't be read. The clips may still play in the swing log above.");
        status("Zip failed — no readable clips");
        return;
      }
      // zipBuild returns small parts; new Blob(parts) skips one big
      // concatenation — peak memory stays ~1x the clips, not 2x.
      var built = zipBuild(entries);
      var blob = new Blob(built.parts, { type: "application/zip" });
      var d = state.sessionStart || new Date();
      function p(n, w) { n = String(n); while (n.length < w) n = "0" + n; return n; }
      var name = "cage-swings-" + d.getFullYear() + p(d.getMonth() + 1, 2) + p(d.getDate(), 2) +
        "-" + p(d.getHours(), 2) + p(d.getMinutes(), 2) + p(d.getSeconds(), 2) + ".zip";
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      clearClipError();
      status("Saved " + name + " (" + entries.length + " swings, " +
        (built.byteLength / 1048576).toFixed(1) + " MB)");
    } catch (e) {
      setClipError("zip failed: " + (e && e.message || e));
    }
  }
  readNext();
}

/* ------------------------------------------------------------------ */
/* Swing pipeline: two-stage recognition                               */
/*  1. SPIKE (immediate): motion signature starts. Preserve pre-roll   */
/*     and start ball tracking NOW — the ball is already flying.       */
/*  2. VALIDATE (~600ms later): prominence confirms a real swing.       */
/*     Only then: beep, log, assemble clip.                            */
/*  If validation rejects, the provisional work is discarded silently. */
/* ------------------------------------------------------------------ */
// Pre-roll preservation, shared by motion spikes and crack triggers.
// (2026-09-26: onBatCrack built a pseudo-pending-spike with no
// tSpike/preChunks — captureSwingClip then selected zero chunks from a
// healthy ring and every crack swing lost its clip.)
// Returns ring chunks with t in [tSpike - CLIP_PREROLL_MS, tSpike].
function preservePreRoll(tSpike) {
  var preStart = tSpike - CLIP_PREROLL_MS;
  var preChunks = [];
  for (var i = 0; i < clipRing.length; i++) {
    if (clipRing[i].t >= preStart && clipRing[i].t <= tSpike) preChunks.push(clipRing[i]);
  }
  return preChunks;
}

function onSpike(spike) {
  if (!shouldLogSwing(state.mode)) return; // pitching: radar logs pitches
  // Preserve the pre-roll window immediately (time-based, not count-based).
  var tSpike = spike.t;
  var preChunks = preservePreRoll(tSpike);
  // Start ball tracking NOW — don't wait for validation.
  var ballPromise = null, ballDiag = {};
  try {
    if (motionSeed) ballPromise = trackBall(motionSeed, ballDiag);
  } catch (e) { ballPromise = null; }
  pendingSpike = { spike: spike, preChunks: preChunks, ballPromise: ballPromise, tSpike: tSpike, ballDiag: ballDiag };
}

function onSpikeRejected(ps) {
  // Validation said "not a swing" (waggle, getting up, walking).
  // Discard the provisional ball track; keep the pre-roll chunks in the
  // ring (they're still valid history for the next spike).
  if (ps.ballPromise && ps.ballPromise.cancel) {
    try { ps.ballPromise.cancel(); } catch (e) {}
  }
  // No beep, no log, no clip. Silent by design.
}

function onSwingValidated(ps) {
  logSwing(false, ps);
}

function markSwingManual() {
  logSwing(true, null);
}

// Single funnel for auto-detected and manually marked swings.
// Manual marks are ground truth: they bypass the cooldown entirely (a
// manual mark is never suppressed by a nearby auto event, nor does it
// suppress auto events). Auto and manual events within ±1.5 s are linked
// by ID so detector recall can be measured honestly afterward.
// Detection is automatic (camera live = detector on). Saving is the user's
// choice: only when state.recording is true are swings logged to the
// session, clips captured, and recall links built. The TV always gets
// tracked swings.
// ps: pending spike {spike, preChunks, ballPromise, tSpike} for auto;
//     null for manual (starts its own ball track + clip).
var RECALL_LINK_MS = 1500;
function logSwing(manual, ps) {
  if (!shouldLogSwing(state.mode)) return; // crack/motion never log pitches
  var now = Date.now();
  if (!manual) {
    if (now < swingCooldownUntil) return;
    swingCooldownUntil = now + COOLDOWN_MS;
  }
  // Live counter always increments — the TV shows every detected swing.
  state.swingCount++;
  mSwings.textContent = state.swingCount;
  if (state.recording) refreshStatusText(); // keeps "● Recording — N swings" live
  drawSwingMarker();
  beep(880, 150);
  // Push the count to the TV on EVERY detection, even when not saving and
  // even before the ball is tracked — so the cage sees the detector working.
  // (The tracked push with exit velo / launch angle below updates it again
  // when the ball flight is measured.)
  if (window.CageCast && CageCast.isConnected()) {
    CageCast.swing({
      n: state.swingCount, count: state.swingCount, mode: "hitting",
      at: new Date().toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})
    });
  }

  // Freeze the saving decision at detection time: a swing spotted while
  // saving is on gets logged even if the user hits Done mid-track.
  var saving = state.recording;
  if (saving) {
    captureSwingClip(state.swingCount, ps);
  }

  // Build the session-log entry only when saving. id is session-relative;
  // liveN is the absolute live count (matches what the TV showed).
  var swingEntry = null;
  if (saving) {
    swingEntry = {
      id: state.swings.length + 1,
      liveN: state.swingCount,
      mode: "hitting",
      atMs: now,
      time: new Date(now).toISOString(),
      sessionTimeSec: (now - state.sessionStart) / 1000,
      manual: !!manual,
      // Detector state at mark time — for later recall comparison.
      detector: {
        hotFrac: lastHotFrac, motionLevel: motionLevel,
        spikeT: ps ? ps.spike.t : null,
        validated: !manual,
        trigger: manual ? "manual" : ((ps && ps.audio) ? "crack" : "motion")
      }
    };

    // Link to counterpart events within ±1.5 s for recall measurement.
    // (Both directions: manual-after-auto and auto-after-manual.)
    var linked = [];
    for (var i = 0; i < state.swings.length; i++) {
      var other = state.swings[i];
      if (!!other.manual === !!manual) continue; // only cross-link auto<->manual
      var dt = Math.abs(other.sessionTimeSec - swingEntry.sessionTimeSec) * 1000;
      if (dt <= RECALL_LINK_MS) {
        linked.push(other.id);
        if (!other.linkedIds) other.linkedIds = [];
        if (other.linkedIds.indexOf(swingEntry.id) < 0) other.linkedIds.push(swingEntry.id);
      }
    }
    if (linked.length) swingEntry.linkedIds = linked;
  }

  // Ball track: for auto swings, use the track that started at spike time
  // (the ball is already 600ms into flight). For manual, start one now.
  var seed = (motionSeed && now - motionSeed.t < 5000) ? motionSeed : null;
  if (saving && swingEntry) {
    swingEntry.motionSeed = seed ? { x: +seed.x.toFixed(3), y: +seed.y.toFixed(3) } : null;
  }

  var ballPromise, ballDiag;
  if (ps && ps.ballPromise) {
    ballPromise = ps.ballPromise;
    ballDiag = ps.ballDiag || {};
  } else {
    ballDiag = {};
    try { ballPromise = trackBall(seed, ballDiag); } catch (e) { ballPromise = Promise.resolve(null); }
  }
  ballPromise.then(function (trail) {
    var result = analyzeSwing(trail, ballDiag);
    // Tee LA estimate: standard track failed (or tracked with no LA) but
    // 3+ post-contact points exist — wait briefly for the radar EV that
    // constrains the fit, then estimate. No radar / bad fit = honest
    // no-track with the tee reason in diagnostics, never a fake LA.
    var teeTrail = ballDiag.teeTrail || (trail && trail.length >= 3 ? trail : null);
    if ((!result.tracked || result.launchAngleDeg == null) &&
        teeTrail && teeTrail.length >= 3) {
      return waitForRadarMph(swingEntry, 2000).then(function (mph) {
        var est = estimateTeeLaunchAngle(teeTrail, ballDiag, mph);
        if (est.estimated) {
          if (swingEntry && isFinite(mph)) {
            swingEntry.radarMph = mph;
            if (pendingRadar && pendingRadar.mph === mph) {
              swingEntry.radarBasis = pendingRadar.basis; pendingRadar = null;
            }
          }
          result = est;
        } else if (!result.tracked && est.reason) {
          result = { tracked: false, reason: result.reason + "; " + est.reason };
        }
        finishSwingResult(result, trail, ballDiag, swingEntry, saving);
      });
    }
    finishSwingResult(result, trail, ballDiag, swingEntry, saving);
  });
}

// Radar EV for the tee fit: already attached, held pending, or arriving
// within timeoutMs. Resolves mph or null (estimator then fails closed).
function waitForRadarMph(entry, timeoutMs) {
  return new Promise(function (resolve) {
    var t0 = Date.now();
    (function poll() {
      if (entry && isFinite(entry.radarMph)) return resolve(entry.radarMph);
      if (pendingRadar && Date.now() - pendingRadar.at < 5000)
        return resolve(pendingRadar.mph);
      if (Date.now() - t0 >= timeoutMs) return resolve(null);
      setTimeout(poll, 100);
    })();
  });
}

function finishSwingResult(result, trail, ballDiag, swingEntry, saving) {
    updateBallDiag(ballDiag, result, trail);
    if (saving && swingEntry) {
      swingEntry.result = result;
      swingEntry.ballDiag = ballDiag; // forensics: blob/streak points, gate margins
      state.swings.push(swingEntry);
      if (state.mode === "hitting") renderSwing(swingEntry);
    }
    // Push to TV via CageCast — update the swing with measured metrics.
    // (The count-only push above already showed this swing on the TV.)
    if (window.CageCast && CageCast.isConnected() &&
        (result.tracked || result.estimated) && state.mode === "hitting") {
      CageCast.swing({
        n: state.swingCount, count: state.swingCount, mode: "hitting",
        exitVeloMph: result.exitVeloMph,
        launchAngleDeg: result.launchAngleDeg,
        // TV ball-in-play: flight plan from this swing's tracked EV+LA
        // (+spray). Null without a real LA — TV then shows metrics only,
        // never a fabricated landing spot. Landing is projected.
        flight: buildTvFlight(result.exitVeloMph, result.launchAngleDeg,
          result.sprayDeg),
        at: new Date().toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})
      });
    }
    if (result.tracked || result.estimated) {
      beep(1320, 120); // second, higher beep: ball tracked / tee LA estimated
      state.lastSpeed.hitting = result.exitVeloMph;
      state.lastLA = result.launchAngleDeg;
      if (state.mode === "hitting") {
        mEV.textContent = result.exitVeloMph.toFixed(0) + " mph";
        // Tee LA is camera-estimated: ~ prefix, never dressed as measured.
        mLA.textContent = (result.estimated ? "~" : "") +
          fmtLA(result.launchAngleDeg, 0);
      }
    }
}

// Null LA = insufficient evidence (a worm-burner and a mis-track look
// identical) — display "—", never a fake 0°.
function fmtLA(la, digits) {
  return (la === null || la === undefined || !isFinite(la)) ? "—" : la.toFixed(digits) + "°";
}

// Ball-detector diagnostics (2026-12-16: "see if you can start seeing
// the baseball again" — swings were AUTO no-track with no visible why).
// Shows what the camera/detector actually saw on the last swing and
// draws the found trail (or best-effort points) on the overlay.
function updateBallDiag(diag, result, trail) {
  var el = document.getElementById("ball-diag");
  if (!el) return;
  diag = diag || {};
  var sens = (typeof getBallSensitivity === "function") ? getBallSensitivity() : "?";
  var cam = video.videoWidth ? video.videoWidth + "x" + video.videoHeight : "no video";
  var parts = [
    "⚾ Ball: " + (result && result.tracked ? "TRACKED"
      : result && result.estimated ? "TEE LA EST" : "no track"),
    "cam " + cam,
    "detector " + sens,
    "frames " + (diag.framesSearched || 0),
    "blob pts " + (diag.blobPoints || 0) + " (best score " + (diag.bestBlobScore || 0) + ")",
    "streak pts " + (diag.streakPoints || 0) + " (best " + (diag.bestStreakScore || 0) + ")"
  ];
  if (diag.failReason) parts.push("fail: " + diag.failReason);
  else if (result && !result.tracked && result.reason) parts.push(result.reason);
  // Trajectory fit forensics: stage/RMSE/LA/projected carry, so a cage
  // test can read back exactly where the pipeline landed.
  if (diag.fitStage) parts.push("fit: " + diag.fitStage);
  else if (typeof diag.fitRmsePx === "number")
    parts.push("fit rmse " + diag.fitRmsePx + "px");
  if (diag.teePoints || diag.teeFailReason || diag.teeEstFailReason)
    parts.push("tee pts " + (diag.teePoints || 0) +
      (diag.teeFitRmsePx != null ? " rmse " + diag.teeFitRmsePx + "px" : "") +
      (diag.teeEstFailReason ? " · " + diag.teeEstFailReason
        : diag.teeFailReason ? " · " + diag.teeFailReason : ""));
  if (result && (result.tracked || result.estimated)) {
    parts.push("LA " + (result.estimated ? "~" : "") +
      fmtLA(result.launchAngleDeg, 1) +
      (result.estimated ? "±" + result.launchAngleErrDeg + "° est" : ""));
    var rangeFt = projectedRangeFt(result.exitVeloMph, result.launchAngleDeg);
    if (rangeFt) parts.push("~" + Math.round(rangeFt) + " ft projected (estimate)");
  }
  if ((diag.blobPoints || 0) + (diag.streakPoints || 0) === 0)
    parts.push("camera saw no moving ball — check light, side-on angle, Detector=Sensitive in dim shed");
  el.textContent = parts.join(" · ");
  // Draw trail points on the overlay so he can see what was found.
  try {
    var pts = (trail && trail.length) ? trail
      : (diag.teeTrailPts && diag.teeTrailPts.length ? diag.teeTrailPts
      : (diag.trailPts || []));
    if (pts.length && overlay.width) {
      octx.save();
      octx.fillStyle = "#ffd60a";
      octx.strokeStyle = "#ffd60a";
      octx.lineWidth = 3;
      octx.beginPath();
      pts.forEach(function (p, i) {
        var u = Array.isArray(p) ? p[0] : p.u;
        var v = Array.isArray(p) ? p[1] : p.v;
        if (i === 0) octx.moveTo(u, v); else octx.lineTo(u, v);
        octx.fillRect(u - 5, v - 5, 10, 10);
      });
      octx.stroke();
      octx.restore();
      setTimeout(function () { octx.clearRect(0, 0, overlay.width, overlay.height); }, 4000);
    }
  } catch (e) {}
}

function renderSwing(entry) {
  if (pendingRadar && Math.abs(entryTimeMs(entry) - pendingRadar.at) < 5000) {
    entry.radarMph = pendingRadar.mph; entry.radarBasis = pendingRadar.basis;
    pendingRadar = null;
  }
  var empty = swingLogEl.querySelector(".empty");
  if (empty) empty.remove();
  var div = document.createElement("div");
  div.dataset.swingId = entry.id;
  div.dataset.mode = "hitting";
  var delBtn = '<button class="swing-del" data-id="' + entry.id + '" data-mode="hitting" title="Delete this entry">✕</button>';
  var srcBadge = entry.manual
    ? ' <span class="src-badge manual">MANUAL</span>'
    : ' <span class="src-badge auto">AUTO</span>';
  var radarNote = (typeof entry.radarMph === "number")
    ? " · Radar " + entry.radarMph + " mph (measured, " +
      (entry.radarBasis || "smartcoach") + ")"
    : "";
  var r = entry.result || {};
  if (r.tracked || r.estimated) {
    div.className = "swing-card tracked";
    div.innerHTML = delBtn +
      "<h3>Hitting · Swing #" + entry.id + srcBadge + " — " + r.exitVeloMph.toFixed(0) + " mph</h3>" +
      '<div class="nums"><span>EV <b>' + r.exitVeloMph.toFixed(1) + " mph</b></span>" +
      "<span>LA <b>" + (r.estimated ? "~" : "") + fmtLA(r.launchAngleDeg, 1) +
      (r.estimated ? "±" + r.launchAngleErrDeg + "° est" : "") + "</b></span>" +
      (projectedRangeFt(r.exitVeloMph, r.launchAngleDeg)
        ? "<span>Dist <b>~" + Math.round(projectedRangeFt(r.exitVeloMph, r.launchAngleDeg)) + " ft projected</b></span>"
        : "") +
      "<span>Direction <b>" + r.direction + "</b></span></div>" +
      '<div class="note">' + r.note + radarNote + " · " +
      new Date(entry.time).toLocaleTimeString() + "</div>";
  } else {
    div.className = "swing-card notracked";
    var bd = entry.ballDiag || {};
    var diagNote = (bd.framesSearched != null)
      ? " Saw: " + (bd.blobPoints || 0) + " blob + " + (bd.streakPoints || 0) +
        " streak pts in " + (bd.framesSearched || 0) + " frames" +
        (bd.failReason ? " (" + bd.failReason + ")" : "") + "."
      : "";
    div.innerHTML = delBtn +
      "<h3>Hitting · Swing #" + entry.id + srcBadge + " — " +
      (typeof entry.radarMph === "number" ? entry.radarMph + " mph" : "no track") + "</h3>" +
      '<div class="note">' + (r.reason || "no track") + "." + diagNote + radarNote +
      " No numbers fabricated.</div>";
  }
  swingLogEl.prepend(div);
  return div;
}

function renderPitch(entry) {
  var empty = swingLogEl.querySelector(".empty");
  if (empty) empty.remove();
  var div = document.createElement("div");
  div.dataset.swingId = entry.id;
  div.dataset.mode = "pitching";
  div.className = "swing-card tracked";
  div.innerHTML =
    '<button class="swing-del" data-id="' + entry.id + '" data-mode="pitching" title="Delete this entry">✕</button>' +
    "<h3>Pitching · Pitch #" + entry.id + " — " + entry.mph + " mph</h3>" +
    '<div class="note">Radar ' + entry.mph + " mph (measured, " +
    (entry.basis || "smartcoach") + ") · " +
    new Date(entry.time).toLocaleTimeString() + "</div>";
  swingLogEl.prepend(div);
  return div;
}

// Rebuild the visible log for the current mode only. The other mode's
// entries stay in state untouched.
function renderLog() {
  if (!swingLogEl) return;
  swingLogEl.innerHTML = "";
  var entries = modeEntries(state.mode);
  if (!entries.length) {
    swingLogEl.innerHTML = '<p class="empty">' + modeLabels(state.mode).empty + "</p>";
    return;
  }
  // Oldest first through prepend = newest on top.
  entries.forEach(function (e) {
    if (state.mode === "pitching") renderPitch(e); else renderSwing(e);
  });
}

// False alarms happen (walk-throughs, net wobble): let the user delete them.
swingLogEl.addEventListener("click", function (ev) {
  var btn = ev.target && ev.target.closest ? ev.target.closest(".swing-del") : null;
  if (!btn) return;
  var id = +btn.getAttribute("data-id");
  var mode = normalizeMode(btn.getAttribute("data-mode") || state.mode);
  var card = swingLogEl.querySelector('[data-swing-id="' + id + '"][data-mode="' + mode + '"]');
  if (card) card.remove();
  if (mode === "pitching") {
    state.pitches = state.pitches.filter(function (s) { return s.id !== id; });
  } else {
    state.swings = state.swings.filter(function (s) { return s.id !== id; });
    for (var i = swingClips.length - 1; i >= 0; i--) {
      if (swingClips[i].id === id) swingClips.splice(i, 1);
    }
  }
  if (!swingLogEl.querySelector(".swing-card")) renderLog();
});

// Wipe the slate for the CURRENT mode only: its log, count, last speed,
// and the TV. The other mode's log is untouched.
// In-page two-tap confirm (2026-12-16): native confirm() can't be driven
// remotely and left the TV showing the old count. First tap arms the
// button ("Tap again to clear"), second tap within 4s clears page + TV.
var clearArmTimer = null;
document.getElementById("btn-clear-swings").addEventListener("click", function () {
  var btn = this;
  if (!modeEntries(state.mode).length && !modeCount(state.mode)) return;
  if (!btn.dataset.armed) {
    btn.dataset.armed = "1";
    btn.textContent = "Tap again to clear";
    clearArmTimer = setTimeout(function () {
      delete btn.dataset.armed;
      btn.textContent = "Clear log";
    }, 4000);
    return;
  }
  clearTimeout(clearArmTimer);
  delete btn.dataset.armed;
  btn.textContent = "Clear log";
  if (state.mode === "pitching") {
    state.pitches = [];
    state.pitchCount = 0;
    state.lastSpeed.pitching = null;
  } else {
    state.swings = [];
    state.swingCount = 0;
    state.lastSpeed.hitting = null;
    state.lastLA = null;
    swingClips.length = 0;
    pendingRadar = null;
  }
  updateModeUI();
  // Reset the TV display too (receiver onReset zeroes count/speed and
  // keeps the mode label) — a session-state message alone left the old
  // count on screen.
  pushModeToTv();
});

function drawSwingMarker() {
  var W = overlay.width, H = overlay.height;
  octx.strokeStyle = "#3ddc84"; octx.lineWidth = 4;
  octx.strokeRect(W*0.3, H*0.3, W*0.4, H*0.4);
  setTimeout(function () {
    octx.clearRect(0, 0, W, H);
  }, 600);
}

/* ------------------------------------------------------------------ */
/* Main loop                                                           */
/* ------------------------------------------------------------------ */
// The loop runs whenever video is live: the motion meter is always on so
// the detector can be tuned before the session; swings only trigger while
// recording.
var loopRunning = false;
var lastFrameTime = 0;
var lastMeterUpdate = 0;
var lastStatusRefresh = 0;
var motionFillEl = null, motionThreshEl = null;

function ensureLoop() {
  if (loopRunning) return;
  loopRunning = true;
  requestAnimationFrame(loop);
}

function updateMotionMeter(hotFrac) {
  if (!motionFillEl) {
    motionFillEl = document.getElementById("motion-fill");
    motionThreshEl = document.getElementById("motion-thresh");
    if (!motionFillEl) return;
  }
  var s = SENS_LEVELS[motionLevel];
  // Threshold line sits at 50%; the bar turns green past the spike floor.
  motionFillEl.style.width = Math.min(100, (hotFrac / (s.spikeMin * 2)) * 100).toFixed(1) + "%";
  motionFillEl.classList.toggle("hot", hotFrac >= s.spikeMin);
}

function loop(ts) {
  requestAnimationFrame(loop);
  // Throttle to ~15 fps for motion detection.
  if (ts - lastFrameTime <= 66) return;
  lastFrameTime = ts;
  try {
    var m = frameMotion();
    // Prove the feed is flowing: identical pixels for 3 s = frozen.
    feedWatchdogTick(m.hash, Date.now());
    lastHotFrac = m.hotFrac;
    if (m.hotX !== null && m.hotY !== null) {
      motionSeed = { x: m.hotX / PROC_W, y: m.hotY / PROC_H, t: Date.now() };
    }
    if (ts - lastMeterUpdate > 200) {
      lastMeterUpdate = ts;
      updateMotionMeter(m.hotFrac);
    }
    // Self-healing status + banner (throttled): the pill and the
    // on-video banner always match the real camera state, even across
    // the play() race right after the camera attaches.
    if (ts - lastStatusRefresh > 500) {
      lastStatusRefresh = ts;
      refreshCameraUI();
    }
    // Detector runs automatically when the camera is live — no Start press
    // needed. state.recording (saving) only controls whether swings are logged.
    if (!cameraLive()) return;
    if (!state.streamOK) {
      // Step 9: stream lost — the frame is frozen, so any "motion" here
      // would be phantom swings. The meter above keeps updating; the
      // detector is gated until the feed recovers.
      return;
    }
    // Auto-start: once the feed has proven it flows, begin the session
    // without a Start tap. After Stop, autoStartDone blocks re-entry.
    maybeAutoStart();
    if (!swingDetector) createDetector();
    // Feed the prominence detector: h = motion level, cx/cy = centroid.
    // Exposure-shift guard: biasRatio near 1 means global illumination
    // change, not motion — feed zero so it can't spike.
    var h = m.biasRatio < BIAS_REJECT ? m.hotFrac : 0;
    var cx = m.hotX !== null ? m.hotX / PROC_W : null;
    var cy = m.hotY !== null ? m.hotY / PROC_H : null;
    var spike = null;
    try {
      spike = swingDetector.push({ t: Date.now(), h: h, cx: cx, cy: cy });
    } catch (e) { spike = null; }
    if (spike && !pendingSpike) {
      onSpike(spike);
    }
    // Validate the pending spike after postMs of data (~600ms).
    if (pendingSpike) {
      var v = null;
      try { v = swingDetector.validate(pendingSpike.spike); } catch (e) {}
      if (v && v.status !== "pending") {
        var ps = pendingSpike;
        pendingSpike = null;
        if (v.valid) onSwingValidated(ps); else onSpikeRejected(ps);
      }
    }
  } catch (e) { /* keep the session alive */ }
}

document.getElementById("motion-sens").addEventListener("change", function (ev) {
  motionLevel = ev.target.value in SENS_LEVELS ? ev.target.value : "normal";
  try { localStorage.setItem("ssc-motion-sens", motionLevel); } catch (e) {}
  createDetector(); // rebuild with new sensitivity
  // The same dropdown drives the BALL detector brightness gates:
  // "sensitive" lowers them for dim garages (2026-10-04: 280 swings, zero
  // tracks — the ball never cleared the normal brightness floors).
  try {
    if (typeof setBallSensitivity === "function") setBallSensitivity(motionLevel);
  } catch (e) {}
});

// Sync the dropdown + ball gates to the restored motionLevel on page load,
// so a refresh can't silently drop back to Normal.
(function syncMotionSensUI() {
  var sel = document.getElementById("motion-sens");
  if (sel) sel.value = motionLevel;
  try {
    if (typeof setBallSensitivity === "function") setBallSensitivity(motionLevel);
  } catch (e) {}
})();

/* ------------------------------------------------------------------ */
/* Bat-crack audio detector (mic).                                      */
/* The crack of the bat is a sharp broadband transient that does not   */
/* care how far the camera is. On trigger it feeds logSwing directly —  */
/* the crack IS the validation signal, no motion spike needed.         */
/* ------------------------------------------------------------------ */
var crackDetector = null;
var crackToggleEl = null, audioFillEl = null, crackStatusEl = null;

/* Mic picker: the crack detector must listen on a mic that actually hears
   the cage. Enumerate inputs, remember the choice, restart the detector
   on switch. Mirrors the camera picker. */
var MIC_DEVICE_KEY = "cage.micDeviceId";

function savedMicDeviceId() {
  try { return localStorage.getItem(MIC_DEVICE_KEY) || ""; } catch (e) { return ""; }
}
function saveMicDeviceId(id) {
  try {
    if (id) localStorage.setItem(MIC_DEVICE_KEY, id);
    else localStorage.removeItem(MIC_DEVICE_KEY);
  } catch (e) {}
}

function listMics() {
  var sel = document.getElementById("mic-select");
  if (!sel || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  var want = savedMicDeviceId();
  navigator.mediaDevices.enumerateDevices().then(function (devs) {
    var mics = devs.filter(function (d) { return d.kind === "audioinput"; });
    var prev = sel.value;
    sel.innerHTML = "";
    if (!mics.length) {
      var o0 = document.createElement("option");
      o0.value = "";
      o0.textContent = "No microphones found";
      sel.appendChild(o0);
      return;
    }
    mics.forEach(function (d, i) {
      var o = document.createElement("option");
      o.value = d.deviceId;
      o.textContent = d.label || ("Mic " + (i + 1));
      sel.appendChild(o);
    });
    var pick = "";
    for (var i = 0; i < mics.length; i++) {
      if (mics[i].deviceId === want) { pick = want; break; }
    }
    sel.value = pick || prev;
    if (!sel.value && mics.length) sel.value = mics[0].deviceId;
  }).catch(function () {});
}

function onBatCrack(info) {
  // No camera, no ball track — ignore.
  try { if (!cameraLive()) return; } catch (e) { return; }
  flashAudioMeter();
  // Pseudo-ps: no motion spike, so logSwing starts its own ball track
  // from the fresh motion seed. trigger:"crack" marks the source.
  // Shape matches what captureSwingClip expects: {spike, preChunks,
  // tSpike} — the old shape omitted tSpike/preChunks and every crack
  // swing's clip selection came back empty.
  var tSpike = (info && info.t) || Date.now();
  logSwing(false, { audio: true, spike: { t: tSpike }, tSpike: tSpike,
    preChunks: preservePreRoll(tSpike) });
}

function updateAudioMeter() {
  if (!crackDetector || !crackDetector.isRunning()) return;
  if (!audioFillEl) audioFillEl = document.getElementById("audio-fill");
  if (!audioFillEl) return;
  var lv = crackDetector.level();
  audioFillEl.style.width = (lv * 100).toFixed(1) + "%";
  audioFillEl.style.background = lv >= 0.66 ? "#3ddc84" : "#ffb020";
  // Flip "mic armed — tap anywhere…" to "mic live" the moment the first
  // tap resumes the AudioContext (poll() retries resume every 30 ms).
  refreshCrackMicLabel();
  requestAnimationFrame(updateAudioMeter);
}

function flashAudioMeter() {
  if (!audioFillEl) audioFillEl = document.getElementById("audio-fill");
  if (!audioFillEl) return;
  audioFillEl.style.width = "100%";
  audioFillEl.style.background = "#3ddc84";
}

function setCrackToggleUI(on, label) {
  if (!crackToggleEl) crackToggleEl = document.getElementById("crack-toggle");
  if (!crackToggleEl) return;
  if (!crackStatusEl) crackStatusEl = document.getElementById("crack-status");
  crackToggleEl.textContent = on ? "🎤 Crack detect: on" : "🎤 Crack detect: off";
  crackToggleEl.classList.toggle("armed", !!on);
  if (crackStatusEl) crackStatusEl.textContent = label || "";
}

/* Crack detect is ON by default (Yancy, 2026-12-10: "the Crack detector
   can be on all the time"). The toggle in Advanced is the only off
   switch, and it persists in localStorage — a fresh load has it on.
   No stored value = on. */
var CRACK_PREF_KEY = "cage.crackDetect";
function crackPrefDefaultOn() {
  try { return localStorage.getItem(CRACK_PREF_KEY) !== "off"; }
  catch (e) { return true; } // storage unavailable: fail ON, never silently off
}
function saveCrackPref(on) {
  try { localStorage.setItem(CRACK_PREF_KEY, on ? "on" : "off"); } catch (e) {}
}

function startCrackDetector() {
  // (Re)start the crack detector on the picked mic (or OS default).
  // Called from the toggle click (a user gesture) and from the boot
  // auto-start below. Without a gesture the AudioContext starts
  // suspended — poll() retries resume() every 30 ms, so the first tap
  // anywhere on the page arms it for real; refreshCrackMicLabel says so
  // honestly until it does.
  setCrackToggleUI(false, "listening…");
  crackDetector = createCrackDetector(onBatCrack);
  crackDetector.setSensitivity(crackSensPref());
  crackDetector.start(crackStatusHandler, savedMicDeviceId() || null);
}

// The mic's AudioContext starts suspended until the first tap/keypress
// anywhere on the page (Chrome autoplay policy) — getUserMedia opens the
// mic, but the analyser hears silence until then. Say so plainly instead
// of claiming "mic live" while it is still deaf.
function crackCtxSuspended() {
  try {
    if (!crackDetector || !crackDetector.isRunning()) return false;
    var tel = crackDetector.telemetry();
    return !!(tel && tel.ctxState === "suspended");
  } catch (e) { return false; }
}
function refreshCrackMicLabel() {
  if (!crackDetector || !crackDetector.isRunning()) return;
  if (!crackStatusEl) crackStatusEl = document.getElementById("crack-status");
  if (!crackStatusEl) return;
  var want = crackCtxSuspended()
    ? "mic armed — tap anywhere once to start listening"
    : "mic live — clap to test";
  if (crackStatusEl.textContent !== want) crackStatusEl.textContent = want;
}

function crackStatusHandler(status) {
  // calibrating | on | denied | mic-gone | error | off
  if (status === "on") {
    setCrackToggleUI(true, "");
    refreshCrackMicLabel();
    updateAudioMeter();
  } else if (status === "calibrating") {
    setCrackToggleUI(false, "stay quiet — calibrating…");
  } else if (status === "denied") {
    crackDetector = null;
    setCrackToggleUI(false, "mic blocked — allow microphone");
  } else if (status === "mic-gone") {
    // Saved mic unplugged: forget it, fall back to the default input.
    saveMicDeviceId("");
    listMics();
    crackDetector = null;
    startCrackDetector();
  } else if (status === "error") {
    crackDetector = null;
    setCrackToggleUI(false, "no mic on this device");
  } else {
    setCrackToggleUI(false, "");
  }
}

document.getElementById("crack-toggle").addEventListener("click", function () {
  // Click = user gesture: satisfies the AudioContext autoplay policy.
  // The choice persists — this is the only off switch, and it is an
  // explicit one, never a silent default.
  if (crackDetector && crackDetector.isRunning()) {
    crackDetector.stop();
    crackDetector = null;
    saveCrackPref(false);
    setCrackToggleUI(false, "");
    return;
  }
  saveCrackPref(true);
  startCrackDetector();
});

// Crack-mic sensitivity (2026-12-16: voice counted as swings). Strict is
// the default; choice persists and applies live to the running detector.
var CRACK_SENS_KEY = "cage.crackSens";
function crackSensPref() {
  try {
    var v = localStorage.getItem(CRACK_SENS_KEY);
    return (v === "normal" || v === "sensitive" || v === "strict") ? v : "strict";
  } catch (e) { return "strict"; }
}
(function initCrackSens() {
  var sel = document.getElementById("crack-sens");
  if (!sel) return;
  sel.value = crackSensPref();
  sel.addEventListener("change", function () {
    try { localStorage.setItem(CRACK_SENS_KEY, sel.value); } catch (e) {}
    if (crackDetector) crackDetector.setSensitivity(sel.value);
  });
})();

// Arm the mic at boot when the preference says on (the default): a normal
// session never silently runs without crack detection. Called once at the
// bottom of this file, in parallel with the camera init.
function maybeAutoStartCrack() {
  if (!crackPrefDefaultOn()) {
    setCrackToggleUI(false, "");
    return false;
  }
  startCrackDetector();
  return true;
}

// Bat calibration: learn the crack of Yancy's actual bats.
// Flow: click "🏏 Calibrate bats" → hit 3 balls with Bat 1, clicking
// "Mark hit" after each → "Next bat" → 3 with Bat 2 → "Done" sets
// the trigger floor from the quieter bat.
(function () {
  var btn = document.getElementById("bat-cal-btn");
  if (!btn) return;
  var origLabel = btn.textContent;
  function setCalUI(html) {
    if (crackStatusEl) crackStatusEl.innerHTML = html;
  }
  btn.addEventListener("click", function () {
    if (!crackDetector || !crackDetector.isRunning()) {
      setCalUI("turn crack detect on first");
      return;
    }
    if (crackDetector.isCalibrating()) {
      // Button acts as "Mark hit" during calibration.
      var rec = crackDetector.markHit();
      var bat = crackDetector.calibrationBat();
      var n = crackDetector.calibrationHits();
      if (rec) {
        setCalUI("Bat " + bat + ": hit " + n + "/3 recorded " +
          "(loudness " + rec.bandE + "). " +
          (n < 3 ? "Hit another, then Mark." :
           bat === 1 ? "<button id='cal-next' class='btn'>Next bat →</button>" :
           "<button id='cal-done' class='btn'>Done ✓</button>"));
        wireCalButtons();
      } else {
        setCalUI("Bat " + bat + ": no sound captured — hit the ball, then Mark.");
      }
      return;
    }
    // Start calibration.
    crackDetector.startCalibration();
    btn.textContent = "📍 Mark hit";
    btn.classList.add("armed");
    setCalUI("Bat 1: hit 3 balls, click <b>Mark hit</b> after each one. I'm listening…");
  });
  function wireCalButtons() {
    var nx = document.getElementById("cal-next");
    if (nx) nx.addEventListener("click", function () {
      crackDetector.nextBat();
      setCalUI("Bat 2: hit 3 balls, click <b>Mark hit</b> after each one.");
    });
    var dn = document.getElementById("cal-done");
    if (dn) dn.addEventListener("click", function () {
      var sum = crackDetector.finishCalibration();
      btn.textContent = origLabel;
      btn.classList.remove("armed");
      if (sum) {
        setCalUI("Calibrated ✓ Bat1×" + sum.bat1 + " Bat2×" + sum.bat2 +
          " — trigger floor " + sum.floor + " (quietest crack " + sum.minBandE + ")");
      } else {
        setCalUI("no hits recorded — calibration cancelled");
      }
    });
  }
  // Expose for the Next/Done buttons wired above.
  window.__wireCalButtons = wireCalButtons;
})();

// Mic picker wiring.
(function () {
  var sel = document.getElementById("mic-select");
  if (sel) sel.addEventListener("change", function () {
    saveMicDeviceId(sel.value);
    if (crackDetector && crackDetector.isRunning()) {
      crackDetector.stop();
      crackDetector = null;
      startCrackDetector(); // still inside the change gesture
    }
  });
  var rescan = document.getElementById("mic-rescan");
  if (rescan) rescan.addEventListener("click", function () { listMics(); });
  try {
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener("devicechange", function () { listMics(); });
    }
  } catch (e) {}
})();

/* ------------------------------------------------------------------ */
/* Live session (no full recording by default).                        */
/* Optional per-swing clips via the toggle (~3 s each, ~1.5 MB).       */
/* ------------------------------------------------------------------ */
var clipToggle = document.getElementById("clip-toggle");
var swingClips = []; // {id, blob} — downloaded as one zip, never per-clip
// (2026-09-26: per-clip a.click() auto-downloads were silently blocked by
// the browser; the app marked them saved anyway and 45 clips never reached
// disk. Clips now stay in memory until the user hits "Download all swings".)

function attachClipPlayer(swingId, blob) {
  var url = URL.createObjectURL(blob);
  // 1) In-page replay on the swing card.
  var card = swingLogEl.querySelector('[data-swing-id="' + swingId + '"]');
  if (card && !card.querySelector("video.swing-clip")) {
    var v = document.createElement("video");
    v.controls = true;
    v.playsInline = true;
    v.preload = "metadata";
    v.src = url;
    v.className = "swing-clip";
    // When Yancy hits play, bring the video into view — no manual
    // scrolling to find which clip is playing.
    v.addEventListener("play", function () {
      try { v.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (e) {}
    });
    card.appendChild(v);
  }
  // 2) "Tap ball": load this clip into the tapper for hand-labeled ground truth.
  if (card && !card.querySelector("button.swing-tapball")) {
    var tb = document.createElement("button");
    tb.className = "btn ghost swing-tapball";
    tb.setAttribute("data-id", swingId);
    tb.textContent = "⚾ Tap ball";
    tb.title = "Load this swing's clip in the tapper and hand-label the ball, frame by frame";
    card.appendChild(tb);
  }
  // 3) Per-clip download (2026-10-04: the batch zip can fail after a long
  // session — grab clips individually during the session instead).
  if (card && !card.querySelector("button.swing-dl")) {
    var dl = document.createElement("button");
    dl.className = "btn ghost swing-dl";
    dl.textContent = "⬇ Clip";
    dl.title = "Download this swing's clip now (don't wait for the batch zip)";
    dl.addEventListener("click", function () {
      var a = document.createElement("a");
      a.href = url;
      a.download = "swing-" + swingId + ".webm";
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
    card.appendChild(dl);
  }
}

// Swing-card "⚾ Tap ball" buttons (added by attachClipPlayer): load the
// swing's clip blob into the calibration tapper's video element.
swingLogEl.addEventListener("click", function (ev) {
  var tb = ev.target && ev.target.closest ? ev.target.closest("button.swing-tapball") : null;
  if (!tb) return;
  var id = +tb.getAttribute("data-id");
  var clip = null;
  for (var i = 0; i < swingClips.length; i++) {
    if (swingClips[i].id === id) { clip = swingClips[i]; break; }
  }
  if (!clip || !clip.blob) return;
  if (window.CalibTapper && typeof window.CalibTapper.loadVideo === "function") {
    window.CalibTapper.loadVideo(clip.blob, { label: "Swing #" + id + " clip", swingId: id });
  }
});

/* ------------------------------------------------------------------ */
/* Auto-start: the session begins itself.                              */
/* Yancy, 2026-12-10: "Most of this should be automatic now." The page */
/* already opens the camera at load and the detector runs whenever the  */
/* camera is live; the only manual step left was Start. Once the feed  */
/* has PROVEN it is flowing (two different frame hashes — a frozen     */
/* GoPro splash never proves flow), begin logging without a tap. The   */
/* Stop button is the only manual control, and hitting it spends the   */
/* auto-start for the rest of the page load, so it can never restart   */
/* a session the user deliberately ended. A feed that never proves     */
/* flow (a still picture so clean not one pixel changes) simply never  */
/* auto-starts — the Start button stays as the manual fallback.        */
/* ------------------------------------------------------------------ */
var autoStartDone = false; // true once a session has started (auto or manual) or the user hit Stop
function autoStartArmed() {
  return !autoStartDone && !state.recording;
}
function shouldAutoStart() {
  // Pure gate, unit-tested: live camera + proven flow + no session yet
  // + auto-start not already spent.
  return autoStartArmed() && cameraLive() && !!feedWatch.proven;
}
function maybeAutoStart() {
  if (!shouldAutoStart()) return false;
  startSession();
  return true;
}

function startSession() {
  autoStartDone = true; // a started session (auto or manual) spends the auto-start
  state.swings = [];
  state.pitches = [];
  state.lastSpeed = { hitting: null, pitching: null };
  state.lastLA = null;
  // Live counters keep going — the TV shows every swing/pitch.
  state.sessionStart = Date.now();
  state.streamGaps = [];   // Step 9: reset the stream-death ledger
  state.streamOK = true;
  state.gapStart = 0;
  swingClips = [];
  // Stream fingerprint at session start (from cast.js health poll, if paired).
  try {
    state.streamStart = window.__streamFingerprint
      ? JSON.parse(JSON.stringify(window.__streamFingerprint)) : null;
  } catch (e) { state.streamStart = null; }
  renderLog();

  // Wake lock: a phone running the session solo must not sleep mid-session.
  try {
    if (navigator.wakeLock) {
      navigator.wakeLock.request("screen").then(function (wl) { wakeLock = wl; }).catch(function () {});
    }
  } catch (e) {}

  state.recording = true;
  updateModeUI();
  refreshStatusText();
  pushModeToTv();
  ensureClipRing(); // ring starts when the camera goes live
  // (attachLocalStream/onRemoteStream) and stays buffered — never throw
  // away pre-Save history. Restarts only on a stream switch.
  btnStart.classList.add("hidden");
  btnStop.classList.remove("hidden");
  btnStop.disabled = false;
  updateModeUI();
  btnDownload.classList.add("hidden");
  document.getElementById("camera-hint").style.display = "none";
  mRec.textContent = clipToggle.checked ? "CLIPS" : "OFF";
  prevFrame = null;
  createDetector(); // fresh prominence detector for the session
  // Prime audio on the user's click so swing beeps aren't blocked later.
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch (e) {}
  ensureLoop();
}

function stopSession() {
  autoStartDone = true; // never auto-restart a session the user ended
  state.recording = false;
  // The clip ring keeps running while the camera is live (it started at
  // camera-live, not at Save) so the next Save has instant pre-roll.
  // ~6MB bounded ring. Detector keeps running if the camera is live —
  // only saving stops.
  if (window.CageCast && CageCast.isConnected()) {
    CageCast.session(cameraLive() ? 'live' : 'idle',
      cameraLive() ? 'Not saving' : 'Session ended', state.mode, modeCount(state.mode));
  }
  if (wakeLock) { try { wakeLock.release(); } catch (e) {} wakeLock = null; }
  refreshStatusText();
  btnStop.classList.add("hidden");
  btnStart.classList.remove("hidden");
  if (btnMark) btnMark.classList.add("hidden");
  btnDownload.classList.remove("hidden");
  btnDownload.disabled = false;
  mRec.textContent = "OFF";
}

/* ------------------------------------------------------------------ */
/* Clip ring buffer: continuous recorder for pre-roll + post-roll.     */
/* MediaRecorder has no pre-roll API, so we record the whole session   */
/* in 500 ms chunks and keep a ring; a swing clip = 3 s pre-roll +     */
/* 2 s post-roll sliced from the ring. The first chunk (EBML header)   */
/* is saved separately and prepended to mid-ring slices so every clip  */
/* is a playable file.                                                 */
/* Caveat: the blob should start at a keyframe or the first ~second    */
/* shows garbage — Chrome emits keyframes at chunk boundaries often    */
/* enough in practice; if clips start blocky, shorten the timeslice.   */
/* ------------------------------------------------------------------ */
var clipRing = [];           // Blobs, oldest first
var CLIP_CHUNK_MS = 500; // MediaRecorder timeslice
var CLIP_PREROLL_MS = 4000; // 4 s pre-roll: set, feet, step, load
var CLIP_POSTROLL_MS = 2000; // 2 s post-roll: follow-through
var CLIP_RING_MAX = 24;      // ~12 s window; bounds memory (~6 MB at 4 Mbps)
var CLIP_MIN_MS = 1500;      // reject "just a picture" clips
var sessionRecorder = null;
var sessionRecorderStream = null;
var clipHeaderChunk = null;  // first chunk = EBML header (Uint8Array); saved
                             // separately so mid-ring clips get a valid init
var clipRing = [];           // [{blob, t}] — t = Date.now() at arrival
var lastChunkT = 0;          // Date.now() of last ondataavailable (stall detector)
var lastRecorderError = null; // last MediaRecorder onerror

function pickSupportedMime(withAudio) {
  var cands = withAudio ? [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
    "video/mp4"
  ] : [
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
    "video/mp4"
  ];
  for (var i = 0; i < cands.length; i++) {
    try {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(cands[i])) return cands[i];
    } catch (e) {}
  }
  return "";
}

function startClipRing() {
  stopClipRing();
  if (!state.stream || !window.MediaRecorder) return;
  try {
    // Build a combined stream: camera video + mic audio (if the crack
    // detector has the mic open). Clips get sound so the bat crack is
    // audible on playback.
    var recStream = state.stream;
    var audioTrk = null;
    try {
      if (typeof crackDetector !== "undefined" && crackDetector && crackDetector.audioTrack) {
        audioTrk = crackDetector.audioTrack();
      }
    } catch (e) { audioTrk = null; }
    if (audioTrk) {
      try {
        recStream = new MediaStream();
        state.stream.getVideoTracks().forEach(function (t) { recStream.addTrack(t); });
        recStream.addTrack(audioTrk);
      } catch (e) { recStream = state.stream; audioTrk = null; }
    }
    var mime = pickSupportedMime(!!audioTrk);
    state.clipMime = mime || null; // Step 10 forensics: stamp the chosen codec
    state.clipHasAudio = !!audioTrk;
    var opts = { videoBitsPerSecond: 4 * 1000 * 1000 };
    if (audioTrk) opts.audioBitsPerSecond = 128 * 1000;
    if (mime) opts.mimeType = mime;
    sessionRecorder = new MediaRecorder(recStream, opts);
    sessionRecorderStream = state.stream;
    clipRing = [];
    clipHeaderChunk = null;
    lastChunkT = 0;
    lastRecorderError = null;
    sessionRecorder.ondataavailable = function (e) {
      if (e.data && e.data.size) {
        var entry = { blob: e.data, t: Date.now() };
        lastChunkT = entry.t;
        if (!clipHeaderChunk) {
          // First chunk has the EBML header — stash its bytes separately.
          // (Read once; the ring keeps the Blob for potential reuse.)
          var rd = new FileReader();
          rd.onload = function () { clipHeaderChunk = new Uint8Array(rd.result); };
          rd.readAsArrayBuffer(e.data);
        }
        clipRing.push(entry);
        while (clipRing.length > CLIP_RING_MAX) clipRing.shift();
      }
    };
    sessionRecorder.onerror = function (ev) {
      lastRecorderError = (ev && ev.error && ev.error.name) || "recorder error";
    };
    sessionRecorder.start(CLIP_CHUNK_MS);
  } catch (e) {
    sessionRecorder = null;
    sessionRecorderStream = null;
  }
}

function stopClipRing() {
  if (sessionRecorder) {
    try { if (sessionRecorder.state !== "inactive") sessionRecorder.stop(); } catch (e) {}
    sessionRecorder = null;
  }
  sessionRecorderStream = null;
  clipRing = [];
  clipHeaderChunk = null;
}

// Chunks from two different encoders do NOT concatenate — if the stream
// changed (camera switch), restart the ring before clipping.
function ensureClipRing() {
  if (state.stream && state.stream !== sessionRecorderStream) startClipRing();
}

// Last clip failure reason, shown in the UI so silent failures are visible.
// (2026-09-24: clips were failing silently — Yancy reported "no video loading".)
var lastClipError = null;
function setClipError(reason) {
  lastClipError = { reason: reason, at: new Date().toISOString() };
  var el = document.getElementById("clip-status");
  if (el) {
    el.textContent = "Clip: " + reason;
    el.className = "clip-status error";
  }
}
function clearClipError() {
  lastClipError = null;
  var el = document.getElementById("clip-status");
  if (el) {
    el.textContent = "";
    el.className = "clip-status";
  }
}

// Capture a coaching clip: 4 s pre-roll (set, feet, step, load) + 2 s
// post-roll (follow-through), assembled with structural verification.
// ps: pending spike for auto (has preChunks); null for manual.
function captureSwingClip(swingId, ps) {
  if (!clipToggle.checked) return;
  ensureClipRing();
  if (!sessionRecorder || sessionRecorder.state === "inactive") {
    setClipError("recorder not running");
    return;
  }
  if (!clipHeaderChunk || !clipHeaderChunk.length) {
    setClipError("no video header — recorder produced no data");
    return;
  }
  var tTrigger = (ps && isFinite(ps.tSpike)) ? ps.tSpike : Date.now();
  // Pre-roll chunks were preserved at spike time (ps.preChunks) — the ring
  // is a sliding window and the swing's pre-roll may have been evicted by
  // the time validation finishes. Use the preserved pre-chunks, then take
  // only the post-trigger portion from the live ring.
  // (2026-09-24: re-selecting pre-roll from the ring found nothing because
  // ball-tracking validation took longer than the ring's history.)
  var preservedPre = (ps && ps.preChunks && ps.preChunks.length) ? ps.preChunks.slice() : null;
  // Wait for post-roll to accumulate, then assemble.
  setTimeout(function () {
    try {
      // Chunk selection is the pure selectClipWindow() helper
      // (clip-assemble.js) — unit-tested, shared by the spike, crack,
      // and manual paths.
      var sel = selectClipWindow(preservedPre, clipRing, tTrigger,
        CLIP_PREROLL_MS, CLIP_POSTROLL_MS);
      if (!sel.length) {
        // Diagnose: is the recorder stalled? (2026-09-24: ring full of stale
        // chunks, none in window — recorder stopped producing data.)
        var now = Date.now();
        var newestAge = clipRing.length ? now - clipRing[clipRing.length-1].t : -1;
        var stalled = lastChunkT && (now - lastChunkT > 3000);
        if (stalled) {
          // Restart the recorder; this swing's clip is lost but the next will work.
          try { startClipRing(); } catch (e) {}
          setClipError("recorder stalled (last chunk " + Math.round((now-lastChunkT)/1000) + "s ago" +
            (lastRecorderError ? ", " + lastRecorderError : "") + ") — restarted, next swing should clip");
        } else {
          setClipError("no video chunks in window (" + clipRing.length + " in ring" +
            (newestAge >= 0 ? ", newest " + Math.round(newestAge/1000) + "s old" : "") + ")");
        }
        return;
      }
      // Convert Blobs to Uint8Arrays for the assembler.
      var pending = sel.length, bufs = new Array(sel.length), failed = false;
      sel.forEach(function (c, idx) {
        var rd = new FileReader();
        rd.onload = function () {
          bufs[idx] = { bytes: new Uint8Array(rd.result), t: c.t };
          if (--pending === 0 && !failed) assemble();
        };
        rd.onerror = function () {
          if (!failed) {
            failed = true;
            setClipError("couldn't read buffered video (chunk " + (idx + 1) + " of " + sel.length + " unreadable)");
          }
        };
        rd.readAsArrayBuffer(c.blob);
      });
      function assemble() {
        try {
          var clip = assembleClip(clipHeaderChunk, bufs, tTrigger,
            CLIP_PREROLL_MS, CLIP_POSTROLL_MS, CLIP_MIN_MS);
          if (!clip) {
            setClipError("auto clip: " + (assembleClip.lastReason || "assembler rejected clip"));
            return;
          }
          var blob = new Blob([clip.data], { type: "video/webm" });
          var fix = (typeof fixWebmDuration === "function")
            ? fixWebmDuration(blob, clip.durationMs)
            : Promise.resolve(blob);
          fix.then(function (fixed) {
            // Health check at capture time (2026-10-04: a 280-clip session
            // ended with every stored blob unreadable at zip time — report
            // a dead clip NOW, not hours later).
            if (!fixed || typeof fixed.size !== "number" || fixed.size === 0) {
              setClipError("clip #" + swingId + " assembled to an empty blob — not stored");
              return;
            }
            // Cap in-memory clips (2026-10-04: 280+ clips ≈ 700MB in one tab
            // contributed to the unreadable-blob failure). Oldest evicted
            // first; the swing card's own player keeps its object URL.
            if (swingClips.length >= 120) {
              swingClips.shift();
              setClipError("clip store full (120) — oldest clip evicted; download clips during the session");
            }
            swingClips.push({ id: swingId, blob: fixed, durationMs: clip.durationMs });
            attachClipPlayer(swingId, fixed);
            clearClipError();
          }, function (err) {
            setClipError("duration fix failed: " + (err && err.message || err));
          });
        } catch (e) {
          setClipError("assembly threw: " + (e && e.message || e));
        }
      }
    } catch (e) {
      setClipError("clip capture threw: " + (e && e.message || e));
    }
  }, CLIP_POSTROLL_MS);
}

function downloadSession() {
  // Swing log JSON (the thing to send for analysis).
  var streamEnd = null;
  try {
    streamEnd = window.__streamFingerprint
      ? JSON.parse(JSON.stringify(window.__streamFingerprint)) : null;
  } catch (e) {}
  var log = {
    exportedAt: new Date().toISOString(),
    // Self-identifying build: ends the "which build made this export" guessing.
    build: (function () {
      try {
        var t = document.getElementById("build-tag");
        return t ? t.textContent.replace(/^build\s+/, "") : null;
      } catch (e) { return null; }
    })(),
    profile: { label: PROFILE.label, verified: PROFILE.verified },
    streamStart: state.streamStart || null,
    streamEnd: streamEnd,
    streamGaps: state.streamGaps || [],
    // Self-diagnosis: if a future export ever shows zero swings again,
    // this block says why (detections vs logged, saving state, camera).
    diagnostics: {
      detections: state.swingCount,
      loggedSwings: state.swings.length,
      wasSavingAtExport: !!state.recording,
      crackDetectOn: (function () {
        try { return !!(crackDetector && crackDetector.isRunning()); }
        catch (e) { return null; }
      })(),
      crackTriggers: (function () {
        try { return crackDetector ? crackDetector.triggerCount() : 0; }
        catch (e) { return null; }
      })(),
      // What the mic has actually heard: peak band energy vs floor/baseline.
      // If swings aren't triggering, this says whether the crack reaches
      // the mic at all.
      crackMic: (function () {
        try { return (crackDetector && crackDetector.isRunning()) ? crackDetector.telemetry() : null; }
        catch (e) { return null; }
      })(),
      // Which mic the picker has selected (label shown in the dropdown).
      crackMicLabel: (function () {
        try {
          var s = document.getElementById("mic-select");
          return (s && s.selectedIndex >= 0) ? s.options[s.selectedIndex].textContent : null;
        } catch (e) { return null; }
      })(),
      // Every audio input the browser sees (labels need mic permission).
      micList: (function () {
        try {
          var s = document.getElementById("mic-select");
          if (!s) return null;
          var out = [];
          for (var i = 0; i < s.options.length; i++) out.push(s.options[i].textContent);
          return out;
        } catch (e) { return null; }
      })(),
      cameraLive: (function () { try { return cameraLive(); } catch (e) { return null; } })(),
      videoSize: (function () {
        try { return (video.videoWidth || 0) + "x" + (video.videoHeight || 0); }
        catch (e) { return null; }
      })(),
      // Last clip failure (2026-09-24: clips were failing silently).
      lastClipError: (function () { try { return lastClipError; } catch (e) { return null; } })(),
      clipsAssembled: (function () { try { return swingClips.length; } catch (e) { return null; } })()
    },
    clipMime: state.clipMime || null,
    calibration: (function () {
      try {
        var lc = window.SessionApp && window.SessionApp.phoneCalibration;
        if (!lc) return null;
        return {
          label: lc.label || null,
          autoAdjusted: !!lc.autoAdjusted,
          meanPx: isFinite(lc.meanPx) ? +lc.meanPx.toFixed(2) : null
        };
      } catch (e) { return null; }
    })(),
    mode: state.mode,
    swings: state.swings.map(function (s) {
      var r = s.result || {};
      return {
        id: s.id, mode: "hitting", time: s.time, sessionTimeSec: +s.sessionTimeSec.toFixed(2),
        manual: !!s.manual, detector: s.detector || null,
        linkedIds: s.linkedIds || [],
        tracked: !!r.tracked,
        exitVeloMph: r.tracked ? +r.exitVeloMph.toFixed(1) : null,
        radarMph: typeof s.radarMph === "number" ? s.radarMph : null,
        radarBasis: s.radarBasis || null,
        launchAngleDeg: r.tracked && isFinite(r.launchAngleDeg) ? +r.launchAngleDeg.toFixed(1) : null,
        projectedRangeFt: r.tracked
          ? (projectedRangeFt(r.exitVeloMph, r.launchAngleDeg) || null) : null,
        fitRmsePx: r.tracked ? r.fitRmsePx : null,
        fitModel: r.tracked ? r.fitModel : null,
        direction: r.tracked ? r.direction : null,
        note: r.tracked ? r.note : r.reason,
        ballDiag: s.ballDiag || null
      };
    }),
    pitches: state.pitches.map(function (p) {
      return {
        id: p.id, mode: "pitching", time: p.time,
        mph: p.mph, basis: p.basis || null
      };
    })
  };
  var b2 = document.createElement("a");
  b2.href = URL.createObjectURL(new Blob([JSON.stringify(log, null, 2)], { type: "application/json" }));
  b2.download = "cage-session-swings.json";
  b2.click();
  // Swing clips are downloaded as one zip via "Download all swings (.zip)"
  // (2026-09-26: the old per-clip re-download loop here was silently blocked
  // by the browser — removed, not fixed).
}


/* Pocket Radar Smart Coach live reading (radar.js), measured mph.
   Hitting: attaches to nearest swing within 5s, else held for the next
   swing. Pitching: the reading itself is the pitch — no bat crack
   needed, a pitch entry is created on the spot. */
var pendingRadar = null;
document.addEventListener("cage-radar", function (ev) {
  var mph = ev.detail.mph, at = ev.detail.at || Date.now();
  var atLabel = new Date(at).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'});
  if (state.mode === "pitching") {
    // Guard a re-notified duplicate of the same pitch.
    var last = state.pitches[state.pitches.length - 1];
    if (last && last.mph === mph && at - last.atMs < 1500) return;
    state.pitchCount++;
    var entry = {
      id: state.pitches.length + 1, liveN: state.pitchCount,
      mode: "pitching", atMs: at, time: new Date(at).toISOString(),
      mph: mph, basis: ev.detail.basis || "smartcoach"
    };
    state.pitches.push(entry);
    state.lastSpeed.pitching = mph;
    renderPitch(entry);
    mSwings.textContent = state.pitchCount;
    mEV.textContent = mph + " mph";
    beep(880, 150);
    refreshStatusText();
    if (window.CageCast && CageCast.isConnected()) {
      CageCast.swing({ n: state.pitchCount, count: state.pitchCount, mode: "pitching", exitVeloMph: mph,
        launchAngleDeg: null, flight: null, at: atLabel });
    }
    return;
  }
  state.lastSpeed.hitting = mph;
  mEV.textContent = mph + " mph";
  var best = findNearestEntry(state.swings, at, 5000);
  if (best) {
    best.radarMph = mph; best.radarBasis = ev.detail.basis;
    renderLog(); // card note now carries the measured radar speed
    if (window.CageCast && CageCast.isConnected()) {
      CageCast.swing({ n: best.liveN || best.id, count: state.swingCount, mode: "hitting", exitVeloMph: mph,
        launchAngleDeg: best.result && isFinite(best.result.launchAngleDeg) ? best.result.launchAngleDeg : null,
        // Radar-measured EV + camera LA/spray (when tracked) flies on TV;
        // radar alone (no LA) stays metrics-only.
        flight: best.result && (best.result.tracked || best.result.estimated)
          ? buildTvFlight(mph, best.result.launchAngleDeg, best.result.sprayDeg)
          : null,
        at: atLabel });
    }
  } else {
    pendingRadar = { mph: mph, basis: ev.detail.basis, at: at };
    if (window.CageCast && CageCast.isConnected()) {
      CageCast.swing({ n: state.swingCount + 1, count: state.swingCount, mode: "hitting", exitVeloMph: mph,
        launchAngleDeg: null, flight: null, at: atLabel });
    }
  }
});

btnStart.addEventListener("click", startSession);
btnStop.addEventListener("click", stopSession);
btnDownload.addEventListener("click", downloadSession);

/* ------------------------------------------------------------------ */
/* Boot: camera source picker + remote (cast) support                  */
/* ------------------------------------------------------------------ */
var remoteMode = false;
var localInited = false;

function setSrcActive(id) {
  ["src-local", "btn-broadcast", "btn-watch"].forEach(function (x) {
    var b = document.getElementById(x);
    if (b) b.classList.toggle("active", x === id);
  });
  // The camera picker only applies to this device's camera.
  var cpr = document.getElementById("camera-picker-row");
  if (cpr) cpr.style.display = (id === "src-local") ? "" : "none";
}

function setProfileWarning(msg) {
  var w = document.getElementById("profile-warn");
  if (w) w.textContent = msg || "";
}

function selectLocal() {
  setSrcActive("src-local");
  var hint = document.getElementById("camera-hint");
  if (hint && !remoteMode) hint.style.display = "";
  // Show the calibration button for the laptop camera too (not just phone).
  var calb = document.getElementById("btn-calibrate");
  if (calb) {
    calb.classList.remove("hidden");
    calb.onclick = function () {
      if (window.PhoneCalib) {
        window.PhoneCalib.open();
      } else {
        setStatus("Calibration script didn't load — refresh the page (footer Refresh button).");
      }
    };
  }
  if (localInited || remoteMode) return;
  localInited = true;
  btnStart.disabled = true;
  listCameras(); // populate early (labels fill in after permission is granted)
  listMics();
  initCamera().then(function () {
    btnStart.disabled = false;
    refreshStatusText();
    ensureLoop();
    listCameras(); // refresh: real device labels need the granted permission
    listMics();
  }).catch(function () {
    statusEl.textContent = "Camera blocked — allow access and reload";
    document.getElementById("camera-hint").textContent =
      "Camera access was denied. Allow camera permission and reload the page.";
  });
}

document.getElementById("src-local").addEventListener("click", selectLocal);
["btn-broadcast", "btn-watch"].forEach(function (id) {
  document.getElementById(id).addEventListener("click", function () { setSrcActive(id); });
});

// Camera picker wiring.
(function () {
  var sel = document.getElementById("camera-select");
  if (sel) sel.addEventListener("change", function () {
    switchLocalCamera(sel.value);
  });
  var rescan = document.getElementById("camera-rescan");
  if (rescan) rescan.addEventListener("click", function () { listCameras(); });
  // Pick up cameras plugged in after page load (e.g. GoPro connected late).
  try {
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener("devicechange", function () { listCameras(); });
    }
  } catch (e) {}
})();

// Called by cast.js when the phone's stream arrives.
// Merge, don't replace: calib.js stashes the live phone calibration on this
// same object, and replacing it would silently drop the calibration.
window.SessionApp = window.SessionApp || {};
window.SessionApp.onRemoteStream = function (stream) {
    remoteMode = true;
    if (state.stream) {
      try { state.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    }
    state.stream = stream;
    resetFeedWatch(); // the phone feed must prove flow from scratch, same as local
    watchStreamEnded(stream);
    video.srcObject = stream;
    playVideo();
    video.onloadedmetadata = function () {
      overlay.width = video.videoWidth || 1280;
      overlay.height = video.videoHeight || 720;
    };
    if (video.readyState >= 1) {
      overlay.width = video.videoWidth || 1280;
      overlay.height = video.videoHeight || 720;
    }
    btnStart.disabled = false;
    statusEl.textContent = "Phone camera connected — ready";
    refreshCameraUI();
    document.getElementById("camera-hint").innerHTML =
      "Viewing the phone's camera — analysis runs on this laptop.<br>" +
      "Load the phone's calibration file below for accurate numbers.";
    setProfileWarning("Using the laptop calibration with the phone camera: numbers are approximate until you load the phone's own calibration export.");
    // Clip ring starts when the camera goes live (same as the local path).
    ensureClipRing();
    // The detector + auto-start loop must run for the phone feed too —
    // without this, a phone-only session never auto-started.
    ensureLoop();
  };
  window.SessionApp.loadProfile = function (p) {
    if (!p || p.format !== "stadium-slugger/cage-calibration" ||
        !p.homography || !p.homography.imageToGround) {
      throw new Error("not a cage calibration profile");
    }
    PROFILE.homography = p.homography;
    if (p.camera) {
      PROFILE.camera = p.camera;
      CAM.x = -p.camera.distanceBehindPlateM;
      CAM.y = p.camera.sideOffsetM;
      CAM.z = p.camera.heightM;
    }
    if (p.heightScale && p.heightScale.samples && p.heightScale.samples.length) {
      var s = p.heightScale.samples;
      PROFILE.heightScale.pxPerM = s.reduce(function (a, b) { return a + b.pxPerM; }, 0) / s.length;
    }
    PROFILE.verified = !!p.verified;
    PROFILE.label = p.label || "custom";
    profileInfoEl.textContent =
      "Profile: " + PROFILE.label + " (verified=" + PROFILE.verified + ") loaded from file.";
    setProfileWarning(p.verified ? "" : "Profile is not verified — numbers are uncalibrated estimates.");
  };

  // Step 9: stream-lifecycle hooks, called by cast.js's watch monitor.
  // streamMuted opens a gap in the session ledger and disarms the
  // detector; streamLive closes the gap. Idempotent — safe to call twice.
  window.SessionApp.streamMuted = function () {
    if (!cameraLive()) return;
    if (state.streamOK) {
      state.streamOK = false;
      state.gapStart = (Date.now() - state.sessionStart) / 1000;
    }
    // Detector gated by streamOK in loop(); nothing to disarm.
  };
  window.SessionApp.streamLive = function () {
    if (!state.streamOK && state.gapStart) {
      state.streamGaps.push({
        startSec: +state.gapStart.toFixed(1),
        endSec: +((Date.now() - state.sessionStart) / 1000).toFixed(1)
      });
    }
    state.streamOK = true;
    state.gapStart = 0;
  };

document.getElementById("profile-file").addEventListener("change", function (ev) {
  var f = ev.target.files && ev.target.files[0];
  if (!f) return;
  var r = new FileReader();
  r.onload = function () {
    try {
      window.SessionApp.loadProfile(JSON.parse(r.result));
    } catch (e) {
      setProfileWarning("Couldn't read that file — export JSON from the calibration wizard.");
    }
  };
  r.readAsText(f);
});

// Tap the preview to (re)start the picture: if autoplay never fired or
// the feed froze, one tap retries play() and clears the frozen flag (the
// watchdog re-flags it within 3 s if the feed is genuinely dead).
var cameraWrap = document.getElementById("camera-wrap");
if (cameraWrap) cameraWrap.addEventListener("click", function () {
  feedWatch.frozen = false;
  feedWatch.lastHash = null;
  playVideo();
  refreshCameraUI();
});

// Default: this device's camera (previous behavior).
selectLocal();
updateModeUI();
refreshCameraUI();
// Crack detect is on by default: arm the mic at boot, in parallel with
// the camera, so a normal session never silently runs without it. First
// run shows the browser's mic Allow prompt; the AudioContext stays
// suspended until the first tap anywhere (autoplay policy) and the mic
// status says so honestly until it does.
maybeAutoStartCrack();

})();
