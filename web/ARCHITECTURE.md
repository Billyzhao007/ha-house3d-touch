# House 3D web app — architecture

A 3D model of the home inside Home Assistant (an iframe / Webpage dashboard on the same origin):
people switch lights, curtains and ACs by touching the fixtures in the model, on phone, tablet and
desktop. three.js + vanilla JS + Vite, no framework. This file maps the code; the user-visible
behaviour is in the project README.

## Modules

```
src/
  main.js            boot: plan -> store -> panel -> world -> mini; wires every callback; HA watchers
  config.js          plan loading (stored in HA, else public/plans/<plan>.json) and normalize(): the one
                     validated shape everything else reads (levels with elevation/bounds, rooms + roomParts,
                     openings, lights incl. plates / dumb devices / curtains, acs, scenes, furniture)
  ha.js              the Home Assistant adapter: borrows the frontend's `hass`; state -> patch
                     (lightReading, acReading), patch -> service calls (callsFor), watch() polling,
                     command(), connection / sun / presence watchers, stored plan
  bridge.js          the seam upstream used for its native shell: canCommand / isLive / isOffline, call()
  store.js           device state + command pipeline (optimistic writes, one command in flight per device,
                     intent hold, cover hold while moving, verify after settle, rollback, status)
  prefs.js           per-device prefs: layout pin, graphics preset (gfx(): the `G` object of the stage)
  timers.js          auto-off timers found in HA; kiosk.js full screen in HA; wake.js Browser Mod screensaver
  ui/
    strings.js       every user-visible string of the main UI (Chinese), T.*
    panel.js         header, floor buttons, side panel cards (tiles), sheets (light, AC, media, display)
    roombar.js       room chips + room card (model-first layout on phones/tablets)
    mini.js          floating controls beside a device in the model
    dom.js           h(), controls, holdToConfirm(): shared press-and-hold for room and whole-home all-off
    touchfx.js       touch-down rings (DOM, next frame); coach.js first-run hints; icons.js
  three/
    world.js         the stage: renderer, scene content per floor, camera rig, picking/input wiring,
                     state sync, the frame loop, the public world API
    daylight.js      sky gradient, hemisphere + moon, sun from sun.sun, window beams, bounced daylight
    lightbudget.js   shadow casters per floor + fixed light slots (no recompiles on toggles)
    pacing.js        frame-rate cap + dynamic-resolution governor (pure logic)
    warmup.js        idle-time shader compile + vertex upload per floor
    post.js          the one render path: HDR target (MSAA/FXAA), TAA, glow, composite, dynamic resolution
    taa.js           temporal anti-aliasing (full tier): depth reprojection, variance clip, settle ramp
    roomlight.js     per-room fill light (lamps without a slot, bounced daylight) via a ShaderLib patch,
                     pooled under the lamps (25 cm weight grid of the floor on show)
    nightlook.js     the night looks soft / bright (exposure, glow, room light, moon, sky by daylight)
    shaderpatch.js   cheaper light/shadow shaders (lightCull, one-tap lamp shadows)
    quality.js       GPU -> tier (low | balanced | full); presets live in prefs.js
    gestures.js      pointer / wheel / Safari gesture events -> tap, hold, drag, transform, wheel…
    picking.js       screen-space picking: hull targets >= 44 pt, occlusion rays, ranking, chooser
    orbit.js         orbit camera: framing, portrait azimuth, direct manipulation, momentum, rubber band
    walk.js          first-person walk mode (eye-height camera, tap-to-glide, doorway rings, stairs)
    house.js         rooms/openings -> floors, walls (outer sides sink for the camera), glass, walk shell
    lights.js ac.js  fixture models + their three.js lights, eased towards the device state
    furniture.js kit.js batch.js zones.js presence.js timer.js   models, materials, static batching,
                     HA group zones, presence figures, countdown badges
  editor/ agent/ island/ demo/   upstream tools (plan editor, AI tools, Mac notch island,
                     mock HA for the public demo) — not part of the daily UI
test/                vitest unit tests (Node; test/setup.js stubs window/location/localStorage)
```

## Data flow

```
Home Assistant frontend (hass.states, callService)
   │  ha.watch(): every 250 ms, per plan item, only changed state objects
   ▼
ha.js lightReading / acReading  ──►  store.applyRemote(update)
                                        │ screen(): keys a local command still owns are held back
                                        ▼
                                   store.state  ──emit──►  world (unit.apply → model + light)
                                        ▲                  panel (tiles, header, sheets)
                                        │                  roombar / mini (their own store.on)
   UI action (tap in model, mini, tile, room card, scene)
        └─► store.setLight / setLights / setAC / applyScene
               write state at once (optimistic) → hold(id, keys) → dispatch → bridge.call('command')
               → ha.command() → callsFor() → hass.callService()
```

- **One command in flight per device.** Changes made meanwhile merge into one follow-up after a
  cool-down (lights 300 ms, ACs 900 ms): a slider drag costs a couple of requests.
- **Intent hold.** Until the device reports the asked value (or HOLD: 2.5 s lights / 6 s ACs after
  the last command), older reports cannot overwrite it. Covers are held until HA reports the motor
  stopped (after it was seen moving), else 6 s, never more than 120 s. Fixtures on one cover entity
  share one hold.
- **Verify.** When a hold ends without confirmation, the store expects the value for 6 s more
  (`pending`), then reports `failed` ('timeout' / 'mismatch'). A refusal rolls back at once and is
  reported once ('refused'). `store.status(id)` = pending | failed | offline | null drives every
  control's feedback; `store.onDeviceError` shows the toast.
- **Day-night shades** are "on" only above their private position `closedAt`; `pos` carries the real
  position for the model (ha.watch + store.sanitizeLight + ha.command's close target).
- Dumb devices mirror their `poweredBy` plate; scenes and "all lights" skip plates, devices and
  `critical` items.

## Input pipeline (the model)

```
pointer / wheel / gesture events
  └─ three/gestures.js  (recognises: down, tap(count), hold, dragStart/drag/dragEnd, transform*,
                         twoTap, wheel(mode pan|zoom|pinch), magnify, hover)
       └─ world.js handlers (one `press` record per touch)
            down:  picker.resolve(x, y, type) → { target } | { many } | nothing
                   → instant feedback (unit lifts, touchfx ring); a cover press may become a drag
                   (only from a real ray hit on the curtain — the 44 pt touch halo is for taps)
            tap:   target → onPick (main.js: toggle, or open mini for an AC) ·
                   many → onAmbiguous (chooser) · floor → wait 280 ms for a double tap →
                   onPick(room) or onRoomZoom (room focus) · walking: doorway/stairs marker, floor glide
            hold:  target → onHold (mini) · many → chooser (finger slides to a row) ·
                   empty floor → onWalkAt (walk in there)
            drag:  cover along its opening axis → onCover(move/end/cancel) · chooser tracking ·
                   walking: look · else orbit.orbitBy
            transform / wheel / magnify → orbit.transform / zoomAt / panBy (walking: a wheel
                   steps, a pinch / magnify zooms the FOV like touch)
```

- **Picking** (`picking.js`): each unit's hit box projected to a convex hull, grown to at least
  44 pt (mouse 18 px) plus slack; candidates ranked by distance / target size, penalties for
  presence figures, dumb devices and plain plates, and partial occlusion; one candidate per HA
  entity. The nearest wins when its lead is ≥ 0.22 or the touch is on it; else the chooser (≤ 6).
  Occlusion: rays from the eye to 7 sample points of the fixture against the floor's opaque meshes'
  oriented boxes, cached per camera pose; hidden groups (sunk outer walls) never pick. Walking uses
  the walker's line of sight instead.
- **Orbit** (`orbit.js`): fitDistance frames a box in the viewport minus header/panel insets;
  chooseAz turns the default azimuth (±100°, 5° steps) when it frames ≥ 10 % larger (portrait
  phones); limits stretch with a rubber band while a gesture is live and spring back on release;
  momentum decays with fixed time constants (turns τ 0.20 s, pans/zooms τ 0.12 s); a view nobody
  moved follows the screen when it rotates/unfolds. A one-finger turn or tilt pivots about the
  view's target — the framed centre, kept on the stage's centre line (canvas minus insets) — held
  at its screen point through the drag and its momentum, so the model turns in place however the
  view is panned. Grabbing re-targets along the sightline to the framed centre's height (clamped
  inside the pan and zoom limits), never below it, so a re-target is not a pan.

## Render loop and quality tiers

- `quality.js` picks a tier from the GPU (and the screen class for Apple GPUs); `prefs.gfx()` turns
  it into `G` (pixelRatio, msaa/fxaa, lightSlots, lampShadowCap, glow, sunShadows, maxFps,
  motionPixelRatio, batch, fastShaders…), overridable in the Display sheet (`world.setGraphics`;
  batch / fastShaders / lightCull need a reload).
- **On demand.** `wake(frames)` requests animation frames only while something changes (camera,
  walls sinking, lamps easing, fans, presence, zones, crossfades); idle = zero draws.
- **Per frame** (`world.js frame`): frame cap (pacing.js) → camera (orbit or walker) → stillness →
  dynamic resolution scale (pacing.js governor; sharp redraw 80 ms after the camera stops) →
  units/walls/presence/zones update → shadow maps only on request or when walls stop →
  `draw`: light budget update → room light update → glow min-size uniforms + night-look glow →
  post.render (`reactive`: something in the scene changed this frame; `cut`: another floor / walk).
- **TAA** (`taa.js`, G.taa, full tier): no jitter — the camera's own motion supplies the sub-pixel
  samples. Each pixel reprojects through the scene depth and the previous view-projection (the
  model is static), clips the Catmull-Rom history sample to its 5-tap neighbourhood (YCoCg, Karis
  weighted) and blends: 0.1 moving, 0.25 reactive, then a settle ramp 1/4, 1/3, 1/2, 1 over 4 still
  frames (`post.fading` keeps the loop drawing), so a still picture is exactly the plain frame and
  idle stays at zero draws. Costs one full-screen pass, one program, a depth texture and two
  history buffers (12 B a pixel).
- **Night look** (`nightlook.js`, prefs.js `nightLook()`, key `house3d.night`): `lookParams(name,
  day)` → daylight.js (exposure, moon, sky, room-light scale and garden share) and world.js
  (post.setGlow). Uniforms and intensities only: switching never compiles.
- **Light budget** (`lightbudget.js`): fixed shadow counts per type per floor and fixed light slots
  per type (60 % spot), filled with lit lights a room at a time, then idle ones — the shader layout
  never changes on a toggle. Lamps without a slot still light their room through `roomlight.js`.
- **Daylight** (`daylight.js`): HA `sun.sun` (or the clock, `ha.sunPosition`) → sun direction in plan
  space (true north), sun intensity/colour, window beams for the floor on show, bounced daylight per
  room into the room light, glass glow, sky gradient, exposure.
- **Warm-up** (`warmup.js`): after the first frame, one floor per idle callback: build its walk shell,
  `compileAsync` with that floor's lighting layout pretended (`asFloor` in world.js), then a 1×1 draw with
  an override material to upload its vertex buffers. First floor switch / walk entry link no
  programs and upload nothing.
- **GPU health** (`checkGpu` in world.js): repeated GL errors free and rebuild shadow maps, then switch lamp
  shadows off for the session (`graphics.fault`).

## Walk mode

`world.enterWalk({x, z})` (long press on a floor, the walk button, a room card) saves the orbit
view, shows the floor's walk shell (full-height walls + ceilings, `house.buildShell`) and the floor
above, hides lower floors' indoor furniture (except under a void), and hands the camera to
`walk.js`: drag looks, tap on the floor glides along a path routed through doorways, rings mark
doorways, tapping a stair (its treads or its sign) walks the camera up or down the flights —
foot, landing, next flight, `walk.stairPath` from the plan's furniture — and switches floors at
the far end (`world.setLevel`; a tap or drag mid-climb skips there, reduced motion switches at
once), WASD/arrows/wheel step, a pinch (touch, trackpad, Safari magnify) zooms the FOV (35–85°).
Picking uses the walker's line of sight. `exitWalk()`
restores the orbit view and its floor.

## The panel (desktop side panel and the list)

`panel.js` builds every tile once. The whole-home list on several floors keeps one `.level-block`
grid per floor, built once; a floor switch only moves the floor on show to the top (CSS order) and
tile `update()` writes to the page only when its content changed. A room's list is laid out flat.
In the model-first layout the cards are not laid out or updated while hidden.

## Extension points

- **A new fixture type**: `config.js` LIGHT_TYPES (+ DEVICE_TYPES / LED_TYPES / RESTING if it is a
  device, has a fixed colour or stands on furniture), a builder in `three/lights.js` (`userData.anim`
  for moving parts, `material.userData.live` for colour-changing ones so batching keeps them), an
  icon in `ui/icons.js`, wording in `ui/strings.js`.
- **A new HA domain or attribute**: `ha.js` lightReading / acReading (state → patch) and callsFor
  (patch → calls); `store.sanitizeLight` for new keys; add cases to `test/ha.test.js`.
- **New UI text**: add a key to `ui/strings.js` (`test/strings.test.js` fails on a missing or unused key).
- **A new graphics setting**: presets in `prefs.js`, the Display sheet in `panel.js`, apply it in
  `world.setGraphics` (or the owning module's `setGraphics`).
- **A new gesture**: recognise it in `gestures.js`, act on it in `world.js`'s handler table.
- **Test hooks**: `window.__house` ({ store, world, panel, config, mini }); `?record` adds
  `window.__houseRec` (rig, camera, scene, orbit, renderer, place(), draw(), pickAt(); `rec.pixelRatio`,
  `rec.moonAz`); `world.bench(seconds)`, `world.settle()`, `world.graphics`.

## Checks

- `npm test` — unit tests (vitest, ~1 s); `npm run test:coverage`; `npm run lint` — ESLint flat config.
- Browser checks: the `window.__house` / `?record` hooks above let a browser automation script drive
  the page (touch-target audits, floor-switch cost, render pixel hashes); those scripts are not part of
  this repository.
