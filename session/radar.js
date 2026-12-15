/* Pocket Radar Smart Coach — live Web Bluetooth (discovery-first).
   No public BLE protocol/UUIDs exist for SR1100 (checked 2026-12-14).
   Dec 14, 2026 field result: connected "SC-126, 2 services" then dropped
   immediately, repeatable. 2 services = GAP 0x1800 + GATT 0x1801 only:
   the radar's custom service was NOT in optionalServices, so Web Bluetooth
   hid it, and subscribing to GATT Service Changed / idle link got dropped.
   Fixes: (1) log every service/characteristic UUID+properties, (2) much
   wider optionalServices net (vendor 16-bit ranges + known UART/serial
   services), (3) subscribe sequentially with try/catch, skip GAP/GATT,
   (4) auto-reconnect up to 5x, (5) keep-alive reads.
   Radar mph is MEASURED; parser candidates labeled with basis.
   Hitting mode: readings are batted balls (Yancy, 2026-12-10). */
(function (global) {
  "use strict";
  function u16(n) {
    return "0000" + ("0000" + n.toString(16)).slice(-4) + "-0000-1000-8000-00805f9b34fb";
  }
  var SERVICES = [
    "battery_service", "device_information",
    "6e400001-b5a3-f393-e0a9-e50e24dcca9e", // Nordic UART
    "49535343-fe7d-4ae5-8fa9-9fafd205e455", // Microchip transparent UART
    "0783b03e-8535-b5a0-7140-a304d2495cb7", // Adafruit UART-ish
    "00005301-0000-0041-4c50-574953450000", // Dialog / Renesas serial (Codeless-ish)
    "569a1101-b87f-490c-92cb-11ba5ea5167c", // Cypress / Infineon custom
    "0000c0de-0000-1000-8000-00805f9b34fb",
    "f000ffc0-0451-4000-b000-000000000000", // TI CC254x OAD-ish
    "0000180a-0000-1000-8000-00805f9b34fb",
    "0000180f-0000-1000-8000-00805f9b34fb",
    "0000181c-0000-1000-8000-00805f9b34fb",
    "00001826-0000-1000-8000-00805f9b34fb",
    "00001816-0000-1000-8000-00805f9b34fb"
  ];
  // Vendor 16-bit ranges where custom serial services commonly live.
  // Web Bluetooth only exposes services declared here, so cast wide.
  for (var n = 0xfe00; n <= 0xffff; n++) SERVICES.push(u16(n));
  for (var m = 0x1802; m <= 0x18ff; m++) SERVICES.push(u16(m));
  var SKIP_SERVICES = {
    "00001800-0000-1000-8000-00805f9b34fb": 1, // GAP
    "00001801-0000-1000-8000-00805f9b34fb": 1  // GATT (Service Changed)
  };
  function plausible(mph) { return mph >= 25 && mph <= 130; }
  function parsePacket(bytes) {
    if (!bytes || !bytes.length) return null;
    var text = "";
    for (var i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    var mm = text.match(/(\d{2,3}(?:\.\d)?)\s*(?:mph)?/i);
    if (mm && /^[\x20-\x7e\r\n]+$/.test(text)) {
      var a = parseFloat(mm[1]);
      if (plausible(a)) return { mph: a, basis: "ascii" };
    }
    if (bytes.length === 1 && plausible(bytes[0]))
      return { mph: bytes[0], basis: "uint8" };
    if (bytes.length >= 2) {
      var le = bytes[0] | (bytes[1] << 8), be = (bytes[0] << 8) | bytes[1];
      if (plausible(le / 10)) return { mph: le / 10, basis: "uint16le/10" };
      if (plausible(be / 10)) return { mph: be / 10, basis: "uint16be/10" };
      if (plausible(le)) return { mph: le, basis: "uint16le" };
      if (plausible(be)) return { mph: be, basis: "uint16be" };
    }
    var hits = [];
    for (var j = 0; j < bytes.length; j++) if (plausible(bytes[j])) hits.push(bytes[j]);
    if (hits.length === 1) return { mph: hits[0], basis: "lone-byte" };
    return null;
  }
  function hex(bytes) {
    return Array.prototype.map.call(bytes, function (b) {
      return ("0" + b.toString(16)).slice(-2);
    }).join(" ");
  }
  function shortUuid(u) {
    var x = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/.exec(u || "");
    return x ? "0x" + x[1] : u;
  }
  function props(c) {
    var p = c.properties, out = [];
    ["read", "write", "writeWithoutResponse", "notify", "indicate"].forEach(function (k) {
      if (p[k]) out.push(k.replace("writeWithoutResponse", "writeNR"));
    });
    return out.join(",");
  }
  var api = { parsePacket: parsePacket, hex: hex, SERVICES: SERVICES,
              shortUuid: shortUuid, SKIP_SERVICES: SKIP_SERVICES };
  if (typeof module !== "undefined" && module.exports) { module.exports = api; return; }
  global.CageRadar = api;

  var device = null, lastMph = null, wantConnected = false,
      reconnects = 0, keepAlive = null, readableChar = null;
  var MAX_RECONNECT = 5;
  function el(id) { return document.getElementById(id); }
  function setStatus(txt) {
    var s = el("radar-status"); if (s) s.textContent = txt;
    var h = el("radar-header"); if (h) h.textContent = txt;
  }
  function logLine(line) {
    var p = el("radar-log");
    try {
      var old = JSON.parse(localStorage.getItem("cage.radar.packets") || "[]");
      old.push({ t: Date.now(), line: line });
      localStorage.setItem("cage.radar.packets", JSON.stringify(old.slice(-200)));
    } catch (e) {}
    if (p) p.textContent = (line + "\n" + p.textContent).slice(0, 4000);
  }
  function logPacket(uuid, bytes) {
    logLine(shortUuid(uuid) + "  " + hex(bytes));
    var parsed = parsePacket(bytes);
    if (parsed && parsed.mph !== lastMph) {
      lastMph = parsed.mph;
      setStatus("📡 Smart Coach: " + parsed.mph + " mph (measured, " + parsed.basis + ")");
      document.dispatchEvent(new CustomEvent("cage-radar", {
        detail: { mph: parsed.mph, basis: parsed.basis, at: Date.now(), raw: hex(bytes) }
      }));
    }
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  async function setup(server) {
    var services = await server.getPrimaryServices();
    var names = services.map(function (s) { return shortUuid(s.uuid); });
    logLine("services (" + services.length + "): " + names.join(" "));
    var subs = 0, seen = 0;
    readableChar = null;
    for (var i = 0; i < services.length; i++) {
      var svc = services[i];
      if (SKIP_SERVICES[svc.uuid]) { logLine("skip " + shortUuid(svc.uuid) + " (GAP/GATT)"); continue; }
      var chars = [];
      try { chars = await svc.getCharacteristics(); }
      catch (e) { logLine("chars fail " + shortUuid(svc.uuid) + ": " + (e.message || e)); continue; }
      for (var j = 0; j < chars.length; j++) {
        var c = chars[j]; seen++;
        logLine("  char " + shortUuid(c.uuid) + " [" + props(c) + "] svc " + shortUuid(svc.uuid));
        if (!readableChar && c.properties.read) readableChar = c;
        if (c.properties.notify || c.properties.indicate) {
          try {
            (function (cc) {
              cc.addEventListener("characteristicvaluechanged", function (ev) {
                logPacket(cc.uuid, new Uint8Array(ev.target.value.buffer));
              });
            })(c);
            await c.startNotifications();
            subs++;
            logLine("  subscribed " + shortUuid(c.uuid));
          } catch (e) {
            logLine("  subscribe FAIL " + shortUuid(c.uuid) + ": " + (e.message || e));
          }
        }
      }
    }
    return { services: services.length, names: names, chars: seen, subs: subs };
  }

  function startKeepAlive() {
    stopKeepAlive();
    if (!readableChar) return;
    keepAlive = setInterval(function () {
      if (device && device.gatt.connected && readableChar) {
        readableChar.readValue().then(function (v) {
          logPacket(readableChar.uuid, new Uint8Array(v.buffer));
        }).catch(function () {});
      }
    }, 10000);
  }
  function stopKeepAlive() { if (keepAlive) { clearInterval(keepAlive); keepAlive = null; } }

  async function connectGatt(isRetry) {
    var server = await device.gatt.connect();
    var info = await setup(server);
    reconnects = 0;
    setStatus("📡 Smart Coach connected: " + (device.name || "radar") + " — " +
      info.services + " services [" + info.names.join(" ") + "], " +
      info.chars + " chars, " + info.subs + " listening. Take a swing.");
    var b = el("btn-radar"); if (b) b.textContent = "📡 Smart Coach — disconnect";
    startKeepAlive();
  }

  async function onDisconnected() {
    stopKeepAlive();
    logLine("disconnected" + (wantConnected ? " (will retry)" : ""));
    if (!wantConnected) {
      setStatus("📡 Smart Coach: disconnected");
      var b = el("btn-radar"); if (b) b.textContent = "📡 Connect Smart Coach";
      return;
    }
    if (reconnects >= MAX_RECONNECT) {
      wantConnected = false;
      setStatus("📡 Smart Coach: keeps dropping after " + MAX_RECONNECT +
        " retries — see packet log below, send it to Snoop");
      var b2 = el("btn-radar"); if (b2) b2.textContent = "📡 Connect Smart Coach";
      return;
    }
    reconnects++;
    setStatus("📡 Smart Coach dropped — reconnect " + reconnects + "/" + MAX_RECONNECT + "…");
    await sleep(1200 * reconnects);
    try { await connectGatt(true); }
    catch (e) {
      logLine("reconnect fail: " + (e.message || e));
      onDisconnected();
    }
  }

  async function connect() {
    if (!navigator.bluetooth) {
      alert("This browser can't do Bluetooth.\nOpen this page in Chrome or Opera on the laptop.");
      return;
    }
    if (device && device.gatt && device.gatt.connected) {
      wantConnected = false; device.gatt.disconnect(); return;
    }
    try {
      setStatus("📡 Smart Coach: pick SC-126…");
      device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true, optionalServices: SERVICES
      });
      wantConnected = true; reconnects = 0;
      device.addEventListener("gattserverdisconnected", onDisconnected);
      logLine("picked " + (device.name || "?") + " id=" + device.id);
      await connectGatt(false);
    } catch (e) {
      wantConnected = false;
      setStatus("📡 Smart Coach: " + (e.message || e));
      logLine("connect fail: " + (e.message || e));
    }
  }
  document.addEventListener("DOMContentLoaded", function () {
    var b = el("btn-radar");
    if (b) b.addEventListener("click", connect);
    if (!navigator.bluetooth) setStatus("📡 Smart Coach: Bluetooth needs Chrome/Opera");
  });
})(typeof window !== "undefined" ? window : this);
