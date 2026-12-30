# ShutterDock

A Zigbee dock for two radio shutter remotes. An ESP32-H2 presses the remotes'
buttons through optocouplers, and Homey sees two shutters
(driver [`shutterdock`](../../app/drivers/shutterdock)).

Status: the sketch compiles and links against Espressif's cores 4.0.0 and 3.3.12. It has
not run on a real board yet.

## Wiring

Board: Waveshare ESP32-H2-Zero. One PC817 optocoupler per button.

| Board pin | Shutter | Direction | Goes to |
|---|---|---|---|
| GPIO10 | 1 | up | SW3 of remote 1 (end button) |
| GPIO11 | 1 | down | SW2 of remote 1 (middle button) |
| GPIO12 | 2 | up | SW3 of remote 2 (end button) |
| GPIO22 | 2 | down | SW2 of remote 2 (middle button) |

SW1 is not used.

For each button:

- Board side: GPIO → 330 Ω → PC817 pin 1. PC817 pin 2 → board GND.
- Remote side: PC817 pins 4 (collector) and 3 (emitter) across the button, pin 4
  on the side with the higher voltage. Measure it with the battery in and the
  button released.
- Never connect the board's GND to the remote.

**Shutter moves the wrong way?** Swap its two GPIO wires (10 with 11, or 12 with
22). Nothing to change in the code or in Homey.

## Flashing

1. Arduino IDE → File → Preferences → Additional boards manager URLs:
   `https://espressif.github.io/arduino-esp32/package_esp32_index.json`
2. Boards Manager → install **esp32 by Espressif Systems**, version **4.0.0** (3.3.12 works too).
3. Open `ShutterDock.ino` and set the Tools menu:

| Setting | Value |
|---|---|
| Board | ESP32H2 Dev Module |
| USB CDC On Boot | Enabled |
| Flash Size | 4MB (32Mb) |
| Partition Scheme | Zigbee ZCZR 4MB with spiffs |
| Zigbee Mode | Zigbee ZCZR (coordinator/router) |

4. Plug in the board, pick its port, upload. No port: hold BOOT while plugging in.

## Pairing

Install the Homey app first, then add a device → Zigbidouille → ShutterDock. The
board's light blinks blue while it waits to be paired. It appears as two shutters,
to rename freely.

The serial monitor (115200 baud) shows `Connected to the Zigbee network`, then a
line such as `Pressing GPIO10: shutter 1 up` for each command. This works before
anything is soldered, so the board can be checked on its own.

To pair again, hold BOOT for 5 seconds: the board leaves its network and waits for
a new one. Once paired it does not accept another network without that.

## Behaviour

- A command presses the button for 400 ms. A second one while the shutter moves
  stops it, like on the remote.
- Presses are queued and played one at a time, 600 ms apart, across both remotes.
- No position is reported: the remotes give no feedback.
