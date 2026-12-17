/* ------------------------------------------------------------------ */
/* Bat-crack audio detector.                                            */
/*                                                                      */
/* Listens on the microphone for the sharp broadband transient of       */
/* bat-on-ball. In a quiet cage the crack is orders of magnitude above  */
/* ambient, so a band-energy jump detector is reliable — and it does    */
/* not care how far the camera is from the batter.                      */
/*                                                                      */
/* Detection: per poll, sum the 1.5–8 kHz band of the FFT, compare      */
/* against a slow ambient baseline plus a calibrated absolute floor,    */
/* and require the energy to be high-frequency dominant (rejects net    */
/* thuds) with a time-domain peak gate (rejects digital noise).         */
/*                                                                      */
/* The crack IS the validation signal: on trigger the callback fires   */
/* straight into logSwing — no motion spike needed.                     */
/*                                                                      */
/* IMPORTANT: the mic stream is opened with echoCancellation,           */
/* noiseSuppression and autoGainControl all OFF. Browser "enhancements" */
/* squash fast transients — exactly what we are listening for.          */
/* ------------------------------------------------------------------ */
function createCrackDetector(onCrack) {
  var FFT_SIZE = 2048;
  var BAND_LO_HZ = 1500;
  var BAND_HI_HZ = 8000;
  var RATIO = 6;             // band energy must exceed baseline x RATIO
  var MIN_RATIO_HF = 0.30;   // band/total energy — crack is HF-dominant
  var MIN_PEAK = 0.01;       // time-domain peak (0..1) — rejects noise floor
  var COOLDOWN_MS = 2500;     // one crack = one swing; net thud lands inside
  var POLL_MS = 30;
  // Voice rejection (2026-12-16: talking counted as swings). A crack is a
  // sharp transient: band energy jumps from near-baseline to peak within
  // one 30 ms poll, then decays fast. Voice ramps up over 100+ ms and
  // sustains. Gates: (a) rise — previous poll must be well below the
  // trigger level; (b) crest — time-domain peak vs RMS in the window
  // (impulse = high crest, voiced speech = low); (c) decay — energy must
  // fall substantially within ~90 ms after the peak, else it's sustained
  // sound (voice/music), not a crack. Sensitivity scales floor+ratio.
  var SENS = {
    strict:  { floorMul: 2.0, ratio: 10, riseMax: 0.35, crestMin: 4.5, decayMax: 0.45 },
    normal:  { floorMul: 1.4, ratio: 8,  riseMax: 0.45, crestMin: 3.5, decayMax: 0.55 },
    sensitive:{ floorMul: 1.0, ratio: 6, riseMax: 0.60, crestMin: 2.5, decayMax: 0.70 }
  };
  var sensName = "strict";   // default stricter — voice must not count
  var prevBandE = 0;
  var pending = null;        // {t, bandE, peak, crest} awaiting decay check

  var ctx = null, analyser = null, stream = null, src = null;
  var freqBytes = null, timeBytes = null;
  var timer = null;
  var running = false;
  var base = 0;              // slow EMA of band energy (ambient)
  var floorAbs = 1200;       // calibrated absolute floor (see calibrate)
  var cooldownUntil = 0;
  var freezeBaseUntil = 0;   // don't let the crack pollute the baseline
  var triggers = 0;
  var lastLevel = 0;         // 0..1 for the meter
  var lastBandE = 0;
  var maxBandE = 0;          // peak-hold of band energy while running
  var maxTotE = 0;           // peak-hold of TOTAL energy — distinguishes a
                             // band-math bug (totE>0, bandE=0) from true silence
  var lastErr = null;        // last exception inside poll(), if any
  var nearMiss = null;       // loudest notable event that did NOT trigger,
                             // with the gates that blocked it
  var pollCount = 0;         // proves poll() is actually executing
  var statusCb = null;
  var binHz = 0, binLo = 0, binHi = 0;
  // Bat calibration: Yancy's two bats sound different. During calibration
  // we record the peak 1 s-window measurements for each marked hit, then
  // set the trigger floor from the quieter bat.
  var calibrating = false;
  var calBat = 0;            // 0 = bat 1, 1 = bat 2
  var calHits = [[], []];    // per-bat: [{bandE, hf, peak}]
  var peakHist = [];         // rolling 1 s of {t, bandE, hf, peak}

  function setStatus(s) { if (statusCb) { try { statusCb(s); } catch (e) {} } }

  function calibrate(done) {
    // 1 s of ambient: measure the cage's own noise floor, then set the
    // absolute trigger floor well above it.
    var samples = [];
    var n = 0;
    var calTimer = setInterval(function () {
      if (!running) { clearInterval(calTimer); return; }
      analyser.getByteFrequencyData(freqBytes);
      var e = bandEnergy();
      samples.push(e);
      if (++n >= 30) {
        clearInterval(calTimer);
        var mean = 0;
        for (var i = 0; i < samples.length; i++) mean += samples[i];
        mean /= samples.length || 1;
        base = mean;
        floorAbs = Math.max(mean * 6, 1200);
        setStatus("on");
        if (done) done();
      }
    }, POLL_MS);
    setStatus("calibrating");
  }

  function bandEnergy() {
    var e = 0;
    for (var i = binLo; i <= binHi && i < freqBytes.length; i++) e += freqBytes[i];
    return e;
  }

  function totalEnergy() {
    var e = 0;
    for (var i = 0; i < freqBytes.length; i++) e += freqBytes[i];
    return e;
  }

  function timePeak() {
    analyser.getByteTimeDomainData(timeBytes);
    var peak = 0;
    for (var i = 0; i < timeBytes.length; i++) {
      var v = Math.abs(timeBytes[i] - 128) / 128;
      if (v > peak) peak = v;
    }
    return peak;
  }

  // Crest factor peak/RMS of the time window: a bat crack is an impulse
  // (crest 5+), voiced speech is quasi-periodic (crest ~2-3).
  function crestFactor() {
    var peak = 0, sumSq = 0;
    for (var i = 0; i < timeBytes.length; i++) {
      var v = (timeBytes[i] - 128) / 128;
      var a = Math.abs(v);
      if (a > peak) peak = a;
      sumSq += v * v;
    }
    var rms = Math.sqrt(sumSq / (timeBytes.length || 1));
    return rms > 0 ? peak / rms : 0;
  }

  // Pure gate decision, exported for synthetic-signal tests.
  // m: {bandE, prevBandE, base, floorAbs, hfRatio, peak, crest,
  //     decayBandE (band energy ~90ms after peak, or null if unknown)}
  function crackGate(m, sens) {
    var s = SENS[sens] || SENS.strict;
    var blocked = [];
    if (!(m.bandE > m.floorAbs * s.floorMul)) blocked.push("floor");
    if (!(m.bandE > m.base * s.ratio)) blocked.push("ratio");
    if (!(m.hfRatio > MIN_RATIO_HF)) blocked.push("hf");
    if (!(m.peak > MIN_PEAK)) blocked.push("peak");
    // Sharp rise: previous poll well below this one (voice ramps slowly).
    if (!(m.prevBandE < m.bandE * s.riseMax)) blocked.push("rise");
    if (!(m.crest >= s.crestMin)) blocked.push("crest");
    // Fast decay: sustained energy = voice, not a transient.
    if (m.decayBandE != null && !(m.decayBandE < m.bandE * s.decayMax))
      blocked.push("decay");
    return { fire: blocked.length === 0, blockedBy: blocked };
  }

  function poll() {
    if (!running) return;
    var now = Date.now();
    pollCount++;
    try {
    if (ctx && ctx.state === "suspended") { try { ctx.resume(); } catch (e) {} }
    analyser.getByteFrequencyData(freqBytes);
    var bandE = bandEnergy();
    var totE = totalEnergy();
    var peak = timePeak();
    lastBandE = bandE;
    if (bandE > maxBandE) maxBandE = bandE;
    if (totE > maxTotE) maxTotE = totE;
    // Meter: band energy relative to the trigger floor.
    lastLevel = Math.max(0, Math.min(1, bandE / (floorAbs * 1.5)));

    if (now < freezeBaseUntil) {
      // let the room settle after a trigger before re-learning ambient
    } else {
      base = base + (bandE - base) * 0.03; // ~1 s time constant
    }

    var hfRatio = totE > 0 ? bandE / totE : 0;
    // Keep a 1 s rolling history for calibration "mark hit".
    var nowMs = now;
    peakHist.push({ t: nowMs, bandE: bandE, hf: hfRatio, peak: peak });
    while (peakHist.length && peakHist[0].t < nowMs - 1000) peakHist.shift();

    var crest = crestFactor();
    // Decay confirmation: a candidate crack must fall off within ~90 ms.
    // Voice sustains, so it gets rejected here instead of counting.
    if (pending && now - pending.t >= 90) {
      var verdict = crackGate({
        bandE: pending.bandE, prevBandE: pending.prevBandE, base: pending.base,
        floorAbs: floorAbs, hfRatio: pending.hf, peak: pending.peak,
        crest: pending.crest, decayBandE: bandE
      }, sensName);
      if (verdict.fire && !calibrating) {
        cooldownUntil = now + COOLDOWN_MS;
        freezeBaseUntil = now + 600;
        triggers++;
        try { onCrack({ t: pending.t, bandE: pending.bandE, peak: pending.peak }); } catch (e) {}
      } else if (!nearMiss || pending.bandE > nearMiss.bandE) {
        nearMiss = { bandE: Math.round(pending.bandE), peak: Math.round(pending.peak * 1000) / 1000,
                     hf: Math.round(pending.hf * 100) / 100,
                     base: Math.round(pending.base),
                     blockedBy: verdict.blockedBy.join("+") || "calibrating" };
      }
      pending = null;
    }
    var cand = crackGate({
      bandE: bandE, prevBandE: prevBandE, base: base, floorAbs: floorAbs,
      hfRatio: hfRatio, peak: peak, crest: crest, decayBandE: null
    }, sensName);
    var fired = false;
    if (cand.fire && now >= cooldownUntil && !pending) {
      pending = { t: now, bandE: bandE, prevBandE: prevBandE, base: base,
                  hf: hfRatio, peak: peak, crest: crest };
    } else if (bandE > floorAbs * 0.25) {
      // Notable energy that did not trigger — remember the loudest one and
      // which gates blocked it, so a quiet detector can explain itself.
      var blocked = cand.blockedBy.slice();
      if (!(now >= cooldownUntil)) blocked.unshift("cooldown");
      if (blocked.length && (!nearMiss || bandE > nearMiss.bandE)) {
        nearMiss = { bandE: Math.round(bandE), peak: Math.round(peak),
                     hf: Math.round(hfRatio * 100) / 100,
                     base: Math.round(base), blockedBy: blocked.join("+") };
      }
    }
    prevBandE = bandE;
    } catch (e) {
      lastErr = String((e && e.message) || e);
    }
  }

  function start(cb, deviceId) {
    // cb(status) — "calibrating" | "on" | "denied" | "mic-gone" | "error" | "off"
    // deviceId: optional exact mic to use (from the mic picker); without it
    // the browser uses the OS default input.
    statusCb = cb || null;
    if (running) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setStatus("error");
      return;
    }
    // NOTE: the AudioContext MUST be created synchronously here, inside the
    // click gesture. Creating it inside the getUserMedia promise (async)
    // leaves it "suspended" under the autoplay policy and the analyser
    // hears silence forever.
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) { setStatus("error"); return; }
    try {
      ctx = new AC();
      if (ctx.state === "suspended") { try { ctx.resume(); } catch (e) {} }
    } catch (e) { setStatus("error"); return; }
    var audioConstr = {
      echoCancellation: false, noiseSuppression: false, autoGainControl: false
    };
    if (deviceId) audioConstr.deviceId = { exact: deviceId };
    navigator.mediaDevices.getUserMedia({ audio: audioConstr }).then(function (s) {
      stream = s;
      try {
        src = ctx.createMediaStreamSource(stream);
      } catch (e) {
        try { ctx.close(); } catch (e2) {}
        ctx = null;
        setStatus("error");
        return;
      }
      analyser = ctx.createAnalyser();
      analyser.fftSize = FFT_SIZE;
      analyser.smoothingTimeConstant = 0; // raw transients, no smearing
      src.connect(analyser);
      binHz = ctx.sampleRate / FFT_SIZE;
      binLo = Math.max(1, Math.floor(BAND_LO_HZ / binHz));
      binHi = Math.min(analyser.frequencyBinCount - 1, Math.ceil(BAND_HI_HZ / binHz));
      freqBytes = new Uint8Array(analyser.frequencyBinCount);
      timeBytes = new Uint8Array(analyser.fftSize);
      running = true;
      maxBandE = 0;
      maxTotE = 0;
      lastErr = null;
      nearMiss = null;
      pollCount = 0;
      timer = setInterval(poll, POLL_MS);
      calibrate();
    }, function (err) {
      try { if (ctx) ctx.close(); } catch (e) {}
      ctx = null;
      // Chosen mic vanished (unplugged)? Tell the page so it can forget the
      // saved id and fall back to the default input.
      if (deviceId && err && (err.name === "OverconstrainedError" || err.name === "NotFoundError")) {
        setStatus("mic-gone");
      } else {
        setStatus("denied");
      }
    });
  }

  function stop() {
    running = false;
    if (timer) { clearInterval(timer); timer = null; }
    try { if (src) src.disconnect(); } catch (e) {}
    try { if (analyser) analyser.disconnect(); } catch (e) {}
    try { if (ctx) ctx.close(); } catch (e) {}
    try { if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    ctx = analyser = stream = src = null;
    setStatus("off");
  }

  return {
    start: start,
    stop: stop,
    _gate: crackGate, // synthetic-signal tests
    setSensitivity: function (name) {
      if (SENS[name]) sensName = name;
      return sensName;
    },
    sensitivity: function () { return sensName; },
    isRunning: function () { return running; },
    triggerCount: function () { return triggers; },
    level: function () { return lastLevel; },
    // Share the mic track with the clip recorder so swing clips get audio.
    // Returns the MediaStreamTrack, or null if the mic isn't open.
    audioTrack: function () {
      try {
        if (stream) {
          var trs = stream.getAudioTracks();
          if (trs && trs.length) return trs[0];
        }
      } catch (e) {}
      return null;
    },
    // Bat calibration: learn the crack signature of Yancy's bats.
    // startCalibration() begins listening; markHit() records the loudest
    // 1 s-window measurement as a hit for the current bat; nextBat()
    // switches to bat 2; finishCalibration() sets the trigger floor from
    // the quieter bat and returns the summary.
    startCalibration: function () {
      calibrating = true; calBat = 0; calHits = [[], []]; peakHist = [];
    },
    calibrationBat: function () { return calBat + 1; },
    calibrationHits: function (bat) { return calHits[bat || calBat].length; },
    markHit: function () {
      if (!calibrating || !peakHist.length) return null;
      var best = peakHist[0];
      for (var i = 1; i < peakHist.length; i++) {
        if (peakHist[i].bandE > best.bandE) best = peakHist[i];
      }
      var rec = { bandE: Math.round(best.bandE),
                  hf: Math.round(best.hf * 100) / 100,
                  peak: Math.round(best.peak * 1000) / 1000 };
      calHits[calBat].push(rec);
      peakHist = [];
      return rec;
    },
    nextBat: function () { if (calibrating) { calBat = 1; peakHist = []; } },
    cancelCalibration: function () { calibrating = false; },
    isCalibrating: function () { return calibrating; },
    finishCalibration: function () {
      calibrating = false;
      var all = calHits[0].concat(calHits[1]);
      if (!all.length) return null;
      // Floor = 60% of the quietest measured crack, but not below the
      // original absolute minimum. Catches the quiet bat, still rejects
      // ambient.
      var minBandE = all[0].bandE;
      for (var i = 1; i < all.length; i++) {
        if (all[i].bandE < minBandE) minBandE = all[i].bandE;
      }
      floorAbs = Math.max(minBandE * 0.6, 1200);
      // Also require the hit to be HF-dominant like the measured cracks.
      var minHf = all[0].hf;
      for (var j = 1; j < all.length; j++) {
        if (all[j].hf < minHf) minHf = all[j].hf;
      }
      // Don't let a single odd measurement collapse the HF gate.
      MIN_RATIO_HF = Math.max(0.20, Math.min(0.30, minHf * 0.8));
      return {
        bat1: calHits[0].length, bat2: calHits[1].length,
        minBandE: Math.round(minBandE),
        floor: Math.round(floorAbs),
        hfGate: Math.round(MIN_RATIO_HF * 100) / 100
      };
    },
    // for the meter's threshold marker: floor relative to meter scale
    floorLevel: function () { return Math.max(0, Math.min(1, floorAbs / (floorAbs * 1.5))); },
    // Mic-hearing telemetry for the export diagnostics: what the mic has
    // actually heard (peak band energy) vs the trigger floor and baseline.
    telemetry: function () {
      var trackInfo = null;
      try {
        var tr = stream && stream.getAudioTracks && stream.getAudioTracks()[0];
        if (tr) trackInfo = tr.readyState + (tr.muted ? "/muted" : "/unmuted") + (tr.enabled ? "" : "/disabled");
      } catch (e) {}
      return {
        floor: Math.round(floorAbs), base: Math.round(base),
        maxBandE: Math.round(maxBandE), maxTotE: Math.round(maxTotE),
        lastBandE: Math.round(lastBandE), lastErr: lastErr,
        nearMiss: nearMiss,
        sampleRate: (function () { try { return ctx ? ctx.sampleRate : 0; } catch (e) { return -1; } })(),
        bins: binLo + "-" + binHi,
        ctxState: (function () { try { return ctx ? ctx.state : "none"; } catch (e) { return "?"; } })(),
        polls: pollCount, track: trackInfo
      };
    }
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { createCrackDetector: createCrackDetector };
}
