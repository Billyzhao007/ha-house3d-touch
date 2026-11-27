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

## Found automatically (nothing to configure)

- **HA groups** (any entity with an `entity_id` member list, nested ones expanded) become group chips and rounded floor zones.
- **Auto-off timers** on a linked device: a plug's own auto-off (TP-Link/Tapo "Auto-off enabled" / "Turn off in" / "Auto-off at"), a countdown number on the same device (Tuya "Timer"), or an automation "turns on → delay → turn off". A draining badge shows in 3D and a countdown in the device's sheet.

`tools/check_plan.py <plan.json>` checks a plan for furniture through walls, overlaps, blocked doors,
seating that doesn't face the room, wall plates hidden behind furniture and more.
