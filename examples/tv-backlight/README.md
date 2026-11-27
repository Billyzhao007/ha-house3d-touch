# TV backlight that follows the picture

An Android TV box (tested on an onn 4K Plus, Android 14) averages the top band of each screen
capture **on the box itself** and sends just three numbers to a Home Assistant webhook. No pixels
leave the TV. HA then colours a lamp behind the TV. House 3D's TV sheet gets a "Backlight from the
picture" section: the follow switch, how often to sample, and how tall the top band is.

```
TV box (tools/onn/topcolor.sh) --POST {r,g,b,dark}--> HA webhook --> lamp behind the TV
        ^ reads /data/local/tmp/topcolor.conf  <-- written over ADB when the helpers change
```

## Setup

`tools/tv_setup.py` does all of this for you, for any number of TVs, and links the dashboard
(see "TV colour watcher & TV/soundbar setup" in the main README). By hand:

1. Add the helpers in [`helpers.yaml`](helpers.yaml), or create them in Settings → Helpers.
2. Push the script to the box and start it once. Needs ADB over the network (developer options).
   ```sh
   adb connect <tv-ip>:5555
   adb push tools/onn/topcolor.sh /data/local/tmp/topcolor.sh
   adb shell 'HA_HOST=<ha-ip> HOOK=<your-webhook-id> setsid nohup sh /data/local/tmp/topcolor.sh >/dev/null 2>&1 </dev/null &'
   ```
   Use a long random webhook id (e.g. `tv_top_color_` plus 12 random characters); it works like a password.
3. Add the two automations:
   - [`follow-screen.yaml`](follow-screen.yaml) takes the webhook and colours the lamp.
   - [`keeper.yaml`](keeper.yaml) restarts the script after a reboot while the TV is on, and passes the interval/band helpers to it. It needs the [Android TV integration](https://www.home-assistant.io/integrations/androidtv/) (ADB) for the box.
4. In House 3D's editor, select the lamp and set "Colour follows" to `input_boolean.tv_backlight_follows_screen`.

The script never sources the config file; it accepts only `INTERVAL=<number>` and `BAND=<1-100>`
lines. A 1080p screencap takes ~330 ms on the onn, so "as fast as it can" is about one sample every 0.7 s.

## About fades

`follow-screen.yaml` sets each colour directly. If you want the lamp to glide between colours,
call your own fade script instead of adding a native `transition:`. Two reasons:
- Some bulbs ignore native transitions (TP-Link Tapo L530).
- Some render the wrong colour in the middle of a fade (IKEA KAJPLATS shows saturated reds and
  oranges as green at mid brightness).

House 3D's dashboard does the same: if a `script.light_soft_fade` exists, colour, white and
brightness changes go through it (`lights`, `to: {hs | kelvin, brightness}`, `seconds`). Without one,
changes are instant.
