/* Pocket Radar Smart Coach — live Web Bluetooth (discovery-first).
   No public BLE protocol exists for SR1100 (checked 2026-12-14), so this
   connects with a broad optionalServices list, subscribes to every
   notify/indicate characteristic it can reach, logs raw packets in the
   panel + localStorage for forensics, and parses plausible mph values.
   Radar mph is MEASURED; parser candidates are labeled with their basis.
   Hitting mode: readings are batted balls (Yancy, 2026-12-10). */
(function (global) {
  "use strict";
  var SERVICES = [
    "battery_service", "device_information", "generic_access",
    "6e400001-b5a3-f393-e0a9-e50e24dcca9e", // Nordic UART
    "0000ffe0-0000-1000-8000-00805f9b34fb", // HM-10
    "0000fff0-0000-1000-8000-00805f9b34fb",
    "0000ffe5-0000-1000-8000-00805f9b34fb",
    "49535343-fe7d-4ae5-8fa9-9fafd205e455", // Microchip transparent UART
    "0783b03e-8535-b5a0-7140-a304d2495cb7", // Adafruit UART-ish
    "0000180a-0000-1000-8000-00805f9b34fb",
    "0000180f-0000-1000-8000-00805f9b34fb",
    "0000181c-0000-1000-8000-00805f9b34fb",
    "00001826-0000-1000-8000-00805f9b34fb", // fitness machine
    "00001816-0000-1000-8000-00805f9b34fb"  // cycling speed
  ];
  function plausible(mph) { return mph >= 25 && mph <= 130; }
  // Parse a notification payload -> {mph, basis} or null. Never invents:
  // only returns values literally encoded in the bytes, in 25-130 range.
  function parsePacket(bytes) {
    if (!bytes || !bytes.length) return null;
    var text = "";
    for (var i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    var m = text.match(/(\d{2,3}(?:\.\d)?)\s*(?:mph)?/i);
    if (m && /^[\x20-\x7e\r\n]+$/.test(text)) {
      var a = parseFloat(m[1]);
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
    // Longer packet: a lone plausible byte with zeros elsewhere.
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
  var api = { parsePacket: parsePacket, hex: hex, SERVICES: SERVICES };
  if (typeof module !== "undefined" && module.exports) { module.exports = api; return; }
  global.CageRadar = api;

  var device = null, lastMph = null;
  function el(id) { return document.getElementById(id); }
  function setStatus(txt) {
    var s = el("radar-status"); if (s) s.textContent = txt;
    var h = el("radar-header"); if (h) h.textContent = txt;
  }
  function logPacket(uuid, bytes) {
    var p = el("radar-log");
    var line = uuid.slice(0, 8) + "  " + hex(bytes);
    try {
      var old = JSON.parse(localStorage.getItem("cage.radar.packets") || "[]");
      old.push({ t: Date.now(), uuid: uuid, hex: hex(bytes) });
      localStorage.setItem("cage.radar.packets", JSON.stringify(old.slice(-100)));
    } catch (e) {}
    if (p) { p.textContent = (line + "\n" + p.textContent).slice(0, 2000); }
    var parsed = parsePacket(bytes);
    if (parsed && parsed.mph !== lastMph) {
      lastMph = parsed.mph;
      setStatus("📡 Smart Coach: " + parsed.mph + " mph (measured, " + parsed.basis + ")");
      document.dispatchEvent(new CustomEvent("cage-radar", {
        detail: { mph: parsed.mph, basis: parsed.basis, at: Date.now(), raw: hex(bytes) }
      }));
    }
  }
  async function connect() {
    if (!navigator.bluetooth) {
      alert("This browser can't do Bluetooth.\nOpen this page in Chrome or Opera on the laptop.");
      return;
    }
    if (device && device.gatt && device.gatt.connected) { device.gatt.disconnect(); return; }
    try {
      device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true, optionalServices: SERVICES
      });
      device.addEventListener("gattserverdisconnected", function () {
        setStatus("📡 Smart Coach: disconnected");
        var b = el("btn-radar"); if (b) b.textContent = "📡 Connect Smart Coach";
      });
      var server = await device.gatt.connect();
      var services = await server.getPrimaryServices();
      var subs = 0;
      for (var i = 0; i < services.length; i++) {
        var chars = [];
        try { chars = await services[i].getCharacteristics(); } catch (e) {}
        for (var j = 0; j < chars.length; j++) {
          (function (c) {
            if (c.properties.notify || c.properties.indicate) {
              c.addEventListener("characteristicvaluechanged", function (ev) {
                logPacket(c.uuid, new Uint8Array(ev.target.value.buffer));
              });
              c.startNotifications().then(function () { subs++; }).catch(function () {});
            }
          })(chars[j]);
        }
      }
      setStatus("📡 Smart Coach connected: " + (device.name || "radar") +
        " — " + services.length + " services, listening. Take a swing.");
      var b = el("btn-radar"); if (b) b.textContent = "📡 Smart Coach — disconnect";
    } catch (e) {
      setStatus("📡 Smart Coach: " + (e.message || e));
    }
  }
  document.addEventListener("DOMContentLoaded", function () {
    var b = el("btn-radar");
    if (b) b.addEventListener("click", connect);
    if (!navigator.bluetooth) setStatus("📡 Smart Coach: Bluetooth needs Chrome/Opera");
  });
})(typeof window !== "undefined" ? window : this);
