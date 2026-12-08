# Plan format

A plan is one JSON document: levels, rooms, openings (doors, windows, open passages), furniture,
lights/devices, ACs/thermostats and scenes. The base format is house-control's; see its
[floor-plan.md](https://github.com/0xProbabillity/house-control/blob/main/docs/floor-plan.md).
[`web/public/plans/demo.json`](../web/public/plans/demo.json) is a complete example. You rarely
write it by hand: the editor (sliders button in the dashboard) edits every field below, and
"Save & apply" stores the plan in Home Assistant (a hidden `house3d-data` dashboard). The stored
plan wins over the bundled one.

Every item is centred on `pos` (`[x, z]` metres, x east, z south) and faces +z before `rot`
(degrees). `link: { "service": "homeassistant", "id": "<entity_id>" }` ties an item to Home Assistant.

## House 3D additions

| Field | On | Meaning |
|---|---|---|
| `partOf: "<room id>"` | room | Another rectangle of that room (L-shapes); no wall between them. |
| `active: false` | room | Not part of the smart home: dimmed in 3D (furniture still shows), left out of the room filter. |
| `hidden: true` | room | Kept out of the room filter (closets…). |
| `showHuman: false` | room | Presence sensors in this room draw no figure. |
| `north` | plan | True north, degrees clockwise from the plan's up. Sunlight follows HA's `sun.sun` (`?sun=az,el` to try a position). |
| `cameras` | plan | Editor-only camera placements: each has a unique `id`, `name` (defaults to `id`), `room` (a part resolves to its main room and floor), `pos: [x, z]` in metres, and optional `entity` (`camera.*`). `y` is height above the room floor (2.4 m); `rot` is heading from +z toward +x (0°); `tilt` is degrees down from horizontal (30°); `fov` is the horizontal field of view (90°). |
| `type` | light | Besides lamps (`ceiling`, `pendant`, `spots`, `floor`, `table`, `strip`): wall plates `switch`, `outlet`; devices `ceilingFan`, `fan`, `floorFan`, `tv`, `soundbar`, `speaker`, `appliance`, `washer`, `dryer`, `fridge`, `bike`, `presence`. |
| `poweredBy: "<item id>"` | device | A dumb device follows that plate's (or smart plug's) on/off; tapping it highlights the plate. |
| `led` | lamp | What a lamp that can't change colour looks like in 3D: Kelvin (default 3000) or `"#rrggbb"`. |
| `hasLight`, `lightString`, `fanString` | ceilingFan | Light kit or not; pull-string states (`"off"`): only what is pulled on runs. |
| `confirm`, `confirmOff`, `critical` | any | Ask before switching (media players ask both ways unless `confirm: false`); `critical` keeps All on/off, scenes and groups away from it (a fridge's plug). |
| `remote`, `volumeScript` | tv | `remote.*` entity for the D-pad (remote.send_command); a script called with `steps: ±1` for volume. |
| `tvColour: {interval, band, light, target, fade}` | tv | The TV sheet's "Backlight from the picture": its `input_number` helpers (sample interval, band), the plan id of the lamp behind it, whose `follow` is the switch, the `input_select` of the light that follows now (the sheet's "Light that follows" swaps it; the follow switch shows on that lamp's sheet), and an `input_number` fade in ms for lamps without a step script that are not KAJPLATS. Without it the sheet uses `input_number.tv_colour_interval` / `tv_colour_band`, `input_select.tv_backlight_target`, `input_select.tv_colour_fade` and the first lamp with `follow`. `tools/tv_setup.py` writes it. |
| `follow` | lamp | An `input_boolean` shown as "follows the picture" in the lamp's sheet (see examples/tv-backlight). |
| `presence`, `moving`, `distance`, `inBed` | presence | Entities of a presence sensor (e.g. an LD2410 radar). A figure stands at the measured distance in the direction the sensor faces, sways while moving, lies on the nearest bed when in bed. |
| `ySnap: false` | small devices | Don't sit on the furniture underneath (soundbars, table lamps, speakers do by default). |
| `type: "thermostat"` | ac | A wall screen instead of a split AC. |

## Fields added in ha-house3d-touch

[`web/public/plans/sample.json`](../web/public/plans/sample.json) (a fictional two-floor house) uses most of them.

| Field | On | Meaning |
|---|---|---|
| `type: "downlight"`, `glowOnly`, `intensity`, `angle` | lamp | A recessed spot. Several fixtures on one circuit share one entity; one carries the light, the rest (`glowOnly`) only glow. |
| `type: "wallSpot"` / `"wallLamp"` | lamp | A wall reading spot / an outdoor wall lantern on the wall line, facing +z turned by `rot`; `y` = height. |
| `type: "cabinetLight"`, `length`, `height`, `y`, `shelves` | lamp | Light inside a built-in cabinet: thin shelf lines across its front. |
| `type: "curtain"`, `kind`, `length`, `y`, `bottom`, `offset`, `outer`, `open`, `closedAt`, `sheerAt`, `label` | device | A curtain on a Home Assistant `cover.*`: brightness = position (1 = open). `kind`: `cloth` / `sheer` (part in the middle, or to one side with `open: "left"` / `"right"`, gathered in the middle with `open: "center"`), `roller` (rolls up; a double roller shows the sheer down to `sheerAt`), `dayNight` (a honeycomb shade that closes down to its most private position `closedAt`, the sheer above it below that). `outer`: hangs on an outer wall and sinks with it. Several items on one entity form a curtain over a corner. Not a lamp: "all off" and scenes leave it alone. |
| `type: "skylight"`, `length`, `depth`, `y`, `tilt`, `panes`, `label` | device | A glass skylight with a shade sliding under it, on a `cover.*`. |
| `level` | any item | Hang it on another floor than its room's (a curtain of a double-height void). |
| `lightCount` | strip | Point lights along the strip. |
| `presenceAny`, `spot` | presence | More sensors for the same figure (any on = present); where the figure stands without a distance. |
| `outdoor: true` | room | A garden "room": groups outdoor lamps; open edges, no roof for the sun. |
| `floor: "slab" \| "none"`, `floorColor`, `floorY` | room | Large tiles / no floor (voids, stairwells); one plain floor colour; a sunken floor. |
| `curb: false`; a `window` in an inner wall | opening | An open edge without the curb; an inner window is a hole without glass, wall below `sill`. |
| `height: "wall"`, `cabinet` (`drawers`), `slab`, `glass`, `floorShape`, `railing`, `block`, `glassPanel`, `pergola`, `greenhouse`, `rock`, `well`, `pillarBasin`, `lantern`, `car`, `plant` (`pot`, `flowers`), `cornerSofa`, `dishwasher`, `roundTable`, `grandPiano`, `pingPong`; `scale`, `scaleY` | furniture | Extra builders: built-in cabinets as tall as the walls, railings along a polyline, garden pieces in plan metres. |
| `stairs` + `slab` at the flight height | furniture | Walk mode climbs flights and landings between floors. |

## Found automatically (nothing to configure)

- **HA groups** (any entity with an `entity_id` member list, nested ones expanded) become group chips and rounded floor zones.
- **Auto-off timers** on a linked device: a plug's own auto-off (TP-Link/Tapo "Auto-off enabled" / "Turn off in" / "Auto-off at"), a countdown number on the same device (Tuya "Timer"), or an automation "turns on → delay → turn off". A draining badge shows in 3D and a countdown in the device's sheet.

`tools/check_plan.py <plan.json>` checks a plan for furniture through walls, overlaps, blocked doors,
seating that doesn't face the room, wall plates hidden behind furniture and more.
