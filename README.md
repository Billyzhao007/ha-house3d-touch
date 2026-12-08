# ha-house3d-touch

A touch-first fork of [kichappa/ha-house3d](https://github.com/kichappa/ha-house3d), the live 3D
home dashboard for Home Assistant. Upstream already draws your floor plan in 3D with real lights,
sunlight and presence figures. This fork reworks how it is used on a phone or tablet: the 3D model
is the whole interface, and you switch lights, curtains and air conditioners by touching them in
the model.

This is a personal spare-time project. All screenshots and the bundled plans show fictional homes.

| Phone, evening | Room card | Floating controls | Walk mode |
|---|---|---|---|
| ![The fictional sample house at night on a phone](docs/touch/phone-night.jpg) | ![The room card of the living room](docs/touch/phone-room.jpg) | ![Brightness and colour temperature beside a pendant](docs/touch/phone-mini.jpg) | ![First-person walk through the sample house](docs/touch/phone-walk.jpg) |

![Desktop layout by day, with the side panel](docs/touch/desktop-day.jpg)

## Relation to upstream

- Built on [kichappa/ha-house3d](https://github.com/kichappa/ha-house3d) (MIT), which itself builds on
  [house-control](https://github.com/0xProbabillity/house-control) (MIT). Both licences are kept:
  [LICENSE](LICENSE) and [web/LICENSE.house-control](web/LICENSE.house-control).
- The upstream history is kept as is. This fork branches from upstream commit
  [`36cea61`](https://github.com/kichappa/ha-house3d/commit/36cea61) (2026-11-26); later upstream
  commits are not merged.
- Everything upstream does (plan editor, TV remote and backlight, timers, groups, kiosk mode, the
  Display panel) is still here; see the
  [upstream README](https://github.com/kichappa/ha-house3d#readme) for those features.
- Removed: the photo-scan page in the frontend. The upstream worker in `tools/pipeline/` is left
  untouched but has no entry point in the UI.

## What this fork adds

**Model-first layout on phones and tablets.** On touch screens and narrow windows only the 3D
model shows. Room chips and floor buttons sit in the thumb zone; the device cards open from a list
button. Desktop browsers keep the side panel. `?ui=model` / `?ui=panel` forces either.

**Direct control in the model** (`web/src/ui/mini.js`, `web/src/three/picking.js`)
- Tap a lamp to switch it; press and hold for a floating control with brightness and colour
  temperature sliders that follows the camera.
- Drag a curtain along its opening direction to set its position; roller, cloth, sheer and
  day-night honeycomb shades are modelled, and skylight shades too.
- Tap an air conditioner for power, mode and target temperature.
- Touch targets are the fixture's projected outline grown to at least 44 pt, so a small distant
  downlight is as easy to hit as a large one. Fixtures hidden behind walls or tall cabinets can't
  be picked. When several fixtures are under a finger, a clearly nearer one wins; otherwise a
  chooser lists them by distance.

**Gesture engine** (`web/src/three/gestures.js`, `web/src/three/orbit.js`): one finger turns,
two fingers pan, pinch and twist with the point under the fingers pinned; momentum and rubber-band
limits; double tap zooms into a room; portrait screens pick the azimuth that frames the house
largest. Trackpad, wheel and Safari gesture events on desktop.

**Room bar and room card** (`web/src/ui/roombar.js`): per-room lamp counts, open curtains and
running ACs at a glance; one tap gives all on / all off (all off needs a long press), a shared
brightness slider, curtains, ACs and the room's scenes.

**Walk mode** (`web/src/three/walk.js`): step into a room at eye height. Drag to look, pinch to
zoom the field of view, tap the floor to glide (paths route through doorways), tap a door ring to
pass through or a stair to climb to the next floor. Walls block both movement and picking.

**Feedback you can trust** (`web/src/store.js`): every command shows its result at once and is
marked as sending until Home Assistant confirms it. A refusal rolls back, a device that never
reports is shown as failed or offline, and a lost connection shows a banner instead of a stream of
errors.

**Rendering** (`web/src/three/`): one HDR render path with temporal anti-aliasing on the full
quality tier (removes shimmer on railings and window frames while the camera moves), a fixed light
budget so switching lamps never recompiles shaders, a per-room fill light pooled under the lamps
for lamps without a light slot, idle-time shader warm-up, zero draws while nothing changes, and
GPU-based quality tiers (`?quality=low|balanced|high`). Two night looks, soft and bright.

**Chinese UI and accessibility**: every string of the daily UI is in one table,
`web/src/ui/strings.js` (Simplified Chinese; the editor stays in English). Sliders are
`role=slider` with arrow-key / VoiceOver support, focus moves into popovers and back, Esc closes,
reduced motion is respected, and text follows the iOS system size in the HA app.

**Code health**: `web/ARCHITECTURE.md` maps the modules and data flow; 156 vitest unit tests and an
ESLint config.

## Try it locally

Node.js 20+.

```sh
cd web
npm ci
npx vite
```

Open `http://localhost:5173/?plan=sample`: a fictional two-floor house with downlights, curtains
and ACs, with device states simulated in the browser. `/?plan=demo` is upstream's one-floor demo
flat. Narrow the window (or use a phone) for the touch layout.

## Install into Home Assistant

Same as upstream: you need an admin user, a way to copy files to `/config/www`, and a long-lived
access token for the setup script.

```sh
tools/install.sh root@homeassistant.local:/config/www/house3d   # or a mounted folder; Windows: tools\install.ps1
HASS_URL=http://homeassistant.local:8123 HASS_TOKEN=<long-lived token> python3 tools/setup_dashboard.py
```

`H3D_CHANNEL=beta` makes `setup_dashboard.py` set up a second dashboard, "House 3D Beta", on
`/local/house3d-beta`, so a new build can be tried next to the one in daily use (install the build
to `/config/www/house3d-beta`). Both read the same stored plan.

Then open House 3D, press the sliders button for the editor, draw your rooms and link each
fixture to an entity. The plan format and the fields this fork adds are in
[docs/plan-format.md](docs/plan-format.md).

## Checks

```sh
cd web
npm test        # vitest: picking, orbit limits and framing, store command pipeline, HA mapping, plan parsing, …
npm run lint    # ESLint
npm run build   # production build in web/dist
```

## Examples

- [`examples/energy-apexcharts/card.yaml`](examples/energy-apexcharts/card.yaml): a 24-hour solar /
  grid / consumption card for [apexcharts-card](https://github.com/RomRider/apexcharts-card),
  unrelated to the 3D view.
- [`examples/tv-backlight/`](examples/tv-backlight/): upstream's TV backlight automation.

## Credits

- [kichappa/ha-house3d](https://github.com/kichappa/ha-house3d) by Kishore S. Shenoy: the Home
  Assistant integration, editor, rendering and everything this fork starts from.
- [house-control](https://github.com/0xProbabillity/house-control) by 0xProbabillity: the original
  3D web app, plan format, furniture and lamp models.
- [three.js](https://threejs.org), [Lucide](https://lucide.dev), [Vite](https://vitejs.dev),
  [Vitest](https://vitest.dev).

## License

[MIT](LICENSE), as upstream.
