# Cage Cast — TV display for the cage

Shows the session on the garage TV (e.g. Vizio via built-in Chromecast):
session state, swing count, and last-swing exit velo / launch angle in
big type readable from across the cage.

## How it works

- `receiver.html` — custom CAF receiver page. Host it on HTTPS (the session
  site on GitHub Pages qualifies). The TV loads this page when you cast.
- `cast-sender.js` — web sender module for the session app. It finds the TV,
  opens a session, and pushes `{session, swing, reset}` messages on the
  namespace `urn:x-cast:com.stadiumslugger.cage`.

The phone stays the brain; the TV is a dumb display. No video is cast —
just tiny JSON messages, so it works fine on the cage Wi-Fi.

## Setup (one time)

1. **Register the receiver.** Go to the Google Cast SDK Developer Console
   (cast.google.com/publish), add a new *Custom Receiver* application, and
   point its URL at the deployed receiver page:
   `https://ydittamore585-sudo.github.io/stadium-slugger-cage/cast/receiver.html`
   You get an **Application ID** (looks like `ABCD1234`).

2. **Put the App ID in the sender.** In the session page's `CageCast.init`
   call, set `appId` to the value from step 1.

3. **Deploy.** Push; GitHub Pages serves the receiver over HTTPS.

4. **Register the TV as a test device** (Developer Console → test devices)
   using the Vizio's Cast serial number, so the unpublished app launches.
   On the TV: Settings → System → Cast → serial shows there. Keep the app
   unpublished while testing; publish only if you ever share it.

5. **Same Wi-Fi.** Phone and TV must be on the same network.

## Testing

1. Open the session page in **Chrome** on the phone (the cast button relies
   on the Cast SDK; other Chromium browsers vary — if the TV never appears
   as a target, switch to Chrome).
2. Tap the 📺 Cast button, pick the Vizio.
3. The TV should show the cage display ("waiting" screen clears on connect).
4. Mark a swing / run a session — numbers appear on the TV within a second.

## Troubleshooting

- **TV not listed:** same Wi-Fi? TV's Cast serial registered as a test
  device? App ID correct in the sender?
- **Connects but stays on "waiting":** the receiver clears it on the first
  message or sender-connected event — check the phone console for
  `[CageCast]` errors.
- **Session drops when the phone sleeps:** keep the session page in the
  foreground during the cage session. (The receiver sets
  `disableIdleTimeout` so the TV side stays up.)

## The field view (ball in play)

The BALL FLIGHT card is original vector art drawn in code
(`drawField` in `receiver.html`): night sky, stands, light towers,
mowed grass, dirt, foul lines, bases, mound, and the 320 ft wall —
every shape placed by the same projector that places the ball, so
flight and field always agree. No photograph ships (the Dec 11
composite photo was dropped Dec 16, 2026; generic drawn field only).

On a hitting swing with a real EV+LA pair (camera-tracked, or
radar-measured EV with camera LA/spray), `buildTvFlight` in
`session/session.js` sends a no-drag projectile flight plan and the
TV animates the ball plate -> projected landing with trail, pulse,
spray dots, and a "NN ft projected" label. The landing is always
projected, never a measured spot. EV alone (radar only, no LA) and
Pitching mode show metrics/label only — no arc, no landing spot.

`test-field-projection.mjs` (`node cast/test-field-projection.mjs`)
executes the page's actual projection block and asserts field
geometry (plate/mound/bases/CF wall), syntax-checks the inline
script, verifies element ids, and re-checks the honesty rules.
`session/test-tv-flight.mjs` covers the flight-plan builder.

## Files

- `receiver.html` — TV dashboard (build tag in the footer)
- `cast-sender.js` — sender module (`CageCast.init/send/session/swing/reset`)
- `test-field-projection.mjs` — projection + honesty checks (see above)
- `README.md` — this file
