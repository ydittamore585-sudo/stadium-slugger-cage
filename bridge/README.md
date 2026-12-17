# Smart Coach BLE Bridge

Feeds Pocket Radar Smart Coach (SC-126) readings into the Cage Session page.
Web Bluetooth can't see the radar's speed service (only GAP + Device Info
show up in the browser, checked 2026-12-16), so this little program talks to
the radar through Windows' own Bluetooth stack and hands packets to the page
over `ws://127.0.0.1:8765`.

## Run it (laptop)

1. Unzip `smart-coach-bridge.zip` anywhere (Desktop is fine). The zip already
   contains `node.exe` and everything it needs — nothing to install, no admin.
2. Turn the Smart Coach on. Make sure the Pocket Radar phone app is **not**
   connected to it (one connection at a time), and Bluetooth is on.
3. Double-click **`start-bridge.bat`**. Leave that window open while you hit.
   - If Windows Firewall asks, allow it (it only listens on this computer,
     127.0.0.1, so the cage page can hear it).
   - You should see it scan, find `SC-126`, connect, run the handshake
     (`[handshake] step 1/2 ok`, then `authenticated — session key OK`),
     and start measuring in mph. The protocol was reverse-engineered
     2026-12-16 from the official Pocket Radar Android app v2.6.2
     (see `protocol.mjs`): the pairing password rides in the radar's
     Bluetooth advertisement, then an AES-128 encrypted session.
     Without that password the radar drops the link in ~1 second.
4. Open the Cage Session page. In **Advanced — camera, sound & TV** the
   `🌉 Bridge:` line shows bridge/radar status. Take a swing: packets print in
   the bridge window, in the page's packet log, and a measured mph attaches
   to the nearest swing (same as the Bluetooth button path).

Every run also writes a `packets-<date>.log` file in this folder with raw
+ decrypted hex and timestamps. **If mph doesn't show, send Snoop that
log.** Speed packets are decrypted type-1 packets with mph in byte 13,
exactly as the official app parses them — no guessed numbers.

## Notes

- The old **📡 Connect Smart Coach** button still works as before; the bridge
  is an additional path, not a replacement. Don't run both at once — the
  radar takes one connection.
- `node bridge.mjs --mock` sends fake packets (no Bluetooth) to test the page.
- Different radar name: `set RADAR_NAME=SC-999` before starting, or edit the
  name pattern in `bridge.mjs`.
- Uses SimpleJSBLE (prebuilt WinRT addon) + `ws`. Personal/noncommercial
  license (NCSL-1.0) — fine for home cage use.
