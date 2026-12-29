# Interviewed device fingerprints

The Zigbee identity of every device adopted here, copied from **Homey Developer
Tools → Zigbee** at pairing time. Homey matches a device to a driver purely by
`manufacturerName` + `productId`, so these must be exact. Add an entry whenever
you adopt a new device.

---

## Heiman HS-720ES — CO detector (driver `co-hs720es`)

> **Status: interviewed 2026-07-29.** Marketing name is "HS-720ES"; the Zigbee
> `modelId` it announces is `JM720ES-EF-3.0`. Homey matches on the modelId, so
> that is what goes in `productId`.

| field | value | confirmed? |
|-------|-------|-----------|
| `manufacturerName` | `HEIMAN` | yes |
| `productId` (modelId) | `JM720ES-EF-3.0` | yes |
| device type | `enddevice` (battery, sleepy) | yes |
| endpoint | `1` | **yes** (Zigbee dump) |
| input clusters | `0` basic, `1` power config, `3` identify, `1280` IAS Zone | **yes** (Zigbee dump, 2 units) |
| IAS `zoneType` | `0x000B` (Carbon Monoxide Sensor) | assumed |

Raw interview row: IEEE `b0:e8:e8:ff:fe:65:f8:f7`, NWK `51717 (CA05)`,
`enddevice`, battery ~10%.

---

## Shelly EM Gen4 — 2-channel energy meter + dry contact (driver `shelly-em-gen4`)

> **Status: fully working 2026-07-30** — both CT channels metering, relay
> switching, reporting pushed on all three. IEEE `ac:eb:e6:ff:fe:c8:29:60`,
> NWK `45790 (B2DE)`, **router** (mains-powered).

Exposed as **three Homey devices** from one node (`zigbee.devices`): channel A
(root), `channel2`, `relay`. Reason: Homey's `cumulative` energy flag is
per-device, and the two clamps need different cumulative settings (main incomer
vs sub-load). Each channel carries a `cumulative` checkbox → `setEnergy()`.

| field | value |
|-------|-------|
| `manufacturerName` | `Shelly` |
| `productId` (modelId) | `EM` |
| **ep1** | **relay / dry contact** — `onOff` (6), groups (4), scenes (5) |
| **ep2** | **CT clamp channel A** — metering (1794), electricalMeasurement (2820) |
| **ep3** | **CT clamp channel B** — metering (1794), electricalMeasurement (2820) |
| Metering `multiplier` / `divisor` | `1` / `1,000,000` (unusually large — see below) |

Matches the Zigbee2MQTT converter for this exact model, S4EM-002CXCEU
([PR #12245](https://github.com/Koenkk/zigbee-herdsman-converters/pull/12245)):
`onOff({endpointNames: ["1"]})`, `electricityMeter({endpointNames: ["2","3"]})`.

### The endpoint mapping cost hours — read this before touching it

For a long stretch the driver derived the layout from the node's own simple
descriptor, which at the time reported the **exact opposite**: metering on ep1,
`onOff` on ep3. Everything followed from that one wrong premise:

- channel B read ep1 (the *relay* endpoint) → `UNSUPPORTED_CLUSTER`, correctly,
  since there is no metering there;
- the relay was commanded on ep3 (a *metering* endpoint) → refused;
- **ep3, the real second CT channel, was never read once.**

This produced a completely wrong conclusion — "the Zigbee firmware only
implements one endpoint, the relay is dead, use Matter instead" — that was
argued confidently and was simply a driver bug. The device does all three jobs
over Zigbee.

The descriptor was not lying so much as **stale**: it was captured before the
device really settled into Zigbee mode, and a later dump showed the correct
layout (ep1 onOff, ep2+ep3 metering). It is nonetheless **hardcoded** in
`discoverEndpoints()` rather than derived, because a known-good mapping from a
working converter beats a descriptor that has already been wrong once.

Method lesson: `UNSUPPORTED_CLUSTER` is the device *refusing*; a timeout is the
device *not answering*. They are not the same evidence, and conflating them is
what made a driver bug look like a firmware limitation. Probe on a quiet radio,
serialised — parallel sub-device init drowns probes in meaningless timeouts.

### Other bugs found on the way

- **`meter_power` showed ~2.78 MWh for a real ~2.78 kWh reading.** Raw
  `currentSummationDelivered` 2,777,998 with `multiplier` 1 and `divisor`
  1,000,000. homey-zigbeedriver's default handling does not apply this device's
  (unusually large) divisor — a ~1000x inflation. Fixed by reading
  multiplier/divisor at init and scaling explicitly; see `fetchMeteringScale` /
  `registerMeterPower`.
- **`reportParser` receives the attribute VALUE, not an object.** Reading
  `report.currentSummationDelivered` off what is actually a number gave
  `undefined` → parser returned `null` → Homey treats `null` as "no update", so
  every report was silently discarded. This looked exactly like "the device
  accepts reporting then never sends any", and a polling workaround was added
  and later removed once the real cause was found.
- **Reporting must be configured explicitly.** `registerCapability` is
  synchronous and only records intent; the ConfigureReporting exchange happens
  later and can fail silently. `verifyReporting()` performs and awaits it so
  success/failure is visible.
- **The relay tile silently reverted on tap** because a failing command is
  reverted by Homey with no error surfaced. The driver now owns the `onoff`
  listener and logs the real reason.
- **Negative power (export) was thrown away.** homey-zigbeedriver's default
  `measure_power` parser for Electrical Measurement does `if (value < 0) return
  null;`, and `null` means "no update" — so on a clamp fitted to the main
  incomer, every reading taken while production exceeded consumption was
  dropped and the tile froze on the last positive value. `activePower` is an
  `int16` precisely so it can be negative. The driver now supplies its own
  parser (`registerMeasurePower`) that keeps the sign.

### Export energy (kWh) — `currentSummationReceived`, confirmed present

`meter_power` reads **`currentSummationDelivered`**, which only ever climbs on
import. Export accumulates in **`currentSummationReceived`** (also `uint48`,
**optional** in the ZCL spec), surfaced as the sub-capability
`meter_power.exported`.

**Confirmed on this unit 2026-08-02**: ep2 answered the read (`raw=0`), accepted
ConfigureReporting, and pushed an unsolicited report a minute later — so the
firmware does implement it. Still probed rather than assumed, because the
attribute is optional and other firmware revisions may not have it: the capability
is added when the read answers and removed on `UNSUPPORTED_ATTRIBUTE`. A timeout
changes nothing and re-probes next restart.

The probe uses its **own** read, not appended to the multiplier/divisor one: an
unsupported attribute can fail a whole multi-attribute request, which would cost
the import reading too.

`applyCumulative()` sets `cumulativeExportedCapability` alongside
`cumulativeImportedCapability`. Without it Homey cannot tell the two
`meter_power.*` registers apart and reads production as consumption.

Still unverified: negative `measure_power` end to end — the unit has only ever
been observed importing.
### What to paste here after interviewing

```
Node: <node id>
manufacturerName: <...>
productId / modelId: <...>
Endpoint 1:
  input clusters:  <list>
  output clusters: <list>
Power source: <battery / mains>
```

---

## Devialet Phantom II 95 dB — stereo pair (driver `devialet`)

> **Status: interviewed 2026-08-01** via `probe/devialet/discover.js` (mDNS +
> local HTTP API). Firmware DOS 2.19.1, ipControlVersion 1.

Local REST API, no auth: `http://<ip>/ipcontrol/v1`. Discovered over mDNS as
`_devialet-http._tcp`, TXT carries `serialNumber`, `model` and `path`.

### The interviewed installation

| Role | Address | Serial | deviceId | Leader |
|---|---|---|---|---|
| `FrontLeft` | 192.168.1.22 | P44X01257P001 | `ad69fbcf-…` | **yes** |
| `FrontRight` | 192.168.1.11 | N51X01406P0LA | `bcbb1e72-…` | no |

Both belong to **one system**: `6bb4f39a-…`, `systemName` "Salon",
`systemType: "stereo"`.

### Why one Homey device per SYSTEM, not per speaker

`{systemId}` and `{groupId}` only accept the literal value `"current"`, which
resolves to the system of whichever speaker receives the request (the
"dispatcher"). So **talking to either speaker controls the whole pair**, and the
two speakers return identical system state.

The upstream app (`winnieoursbrun/homey-devialet`) creates one Homey device per
mDNS result, so a stereo pair yields two tiles fighting over one system. Here a
tile maps to a system and keeps **both addresses**, retrying the other when one
does not answer.

Caveat: *reading* a system setting works from any member, but *changing* one
requires the system leader to be reachable. The dispatcher forwards to it.

### Sources on this installation (7)

| Type | Host | Meaning |
|---|---|---|
| `bluetooth`, `airplay2`, `spotifyconnect`, `upnp`, `raat` | FrontLeft | non-physical, all hosted on one speaker |
| `opticaljack` | FrontLeft | the left speaker's own jack |
| `opticaljack` | FrontRight | the right speaker's own jack |

`sourceId`s are UUIDv4 and **not stable** — resolve them at runtime by matching
`type`, plus the host's `role` to tell the two jacks apart (the API docs say to
use `deviceId` for exactly this). Map `deviceId` → `role` from
`GET /systems/current` → `devices[]`.

Switch input with `POST /groups/current/sources/{sourceId}/playback/play`.

### Endpoints used

```
GET  /devices/current                                   deviceId, systemId, role, isSystemLeader
GET  /systems/current                                   systemName, systemType, devices[], availableFeatures
GET  /groups/current/sources                            [{sourceId, deviceId, type}]
GET  /groups/current/sources/current                    source, playingState, muteState, metadata
POST /groups/current/sources/{sourceId}/playback/play    switch input
POST /groups/current/sources/current/playback/{pause|next|previous|mute|unmute}
GET  /systems/current/sources/current/soundControl/volume    {volume} 0-100
POST /systems/current/sources/current/soundControl/volume    {volume}
POST /systems/current/sources/current/soundControl/{volumeUp|volumeDown}   5% steps
```

---

## Xiaomi Robot Vacuum 5 — `xiaomi.vacuum.ov31gl` (driver `vacuum5`)

> **Status: swept live 2026-08-02**, firmware `1.2.20`, model `OV31GL`.
> Not Zigbee — miIO over UDP, credentials in the repo-root `.env` under
> `VACUUM5_`. Interviewed with [`probe/vacuum5`](../probe/vacuum5).

**It shares no field numbering with the X20+.** Its service 4 is the *alarm*,
so there is no `4/7`; every field had to be found again. 164 readable
properties, against ~30 on the `c102gl`.

### The published spec is wrong again

[home.miot-spec.com](https://home.miot-spec.com/spec/xiaomi.vacuum.ov31gl) gives
the status enum as `1` Standby · `2` Charging · `4` Working · `5` Paused ·
`6` Returning · `15` Error · `16` Sweeping+Mopping. The robot reports **`14`
while docked** and **`1` while cleaning**, and never reported `16` through an
entire vacuum+mop run. Same lesson as the `d109gl` spec on the X20+: sweep, do
not read.

The spec also labels `2/3` as `fault`. It is not.

### Field map

| field | meaning |
|-------|---------|
| **`2/2`** | **status** — `1` standby off-dock (counters frozen) · `2` on the dock · `4` **cleaning** · `5` paused · `6` returning at the end of the job · `7` at the station (mop prep, or mid-clean rinse) · `9` washing the mop · `14` on the dock · **`20` driving home MID-CLEAN to rinse the mop** |
| **`2/3`** | **pending task** — `100008` none · `100028` a job is under way |
| **`2/6`** | **cleaned area, in hundredths of m²** (`5700` = 57 m²) — resets at job start |
| `2/7` | cleaning time in **seconds** — resets at job start |
| `2/11` | mop fitted |
| `2/18` | station, as a JSON **string** `{"mode":n}` — `3` preparing, `1` idle at the dock, `0` while the robot is away |
| `2/66` | **fault**, as a JSON string `{"ts":…,"fault":[0]}` |
| `2/90` | minutes left on the drying cycle |
| `3/1` · `3/2` | battery · charging (`1` on dock, `2` off dock) |

`2/16` carries the room list, `10/3` the cleaning history, `10/5` the maps —
richer than anything the `c102gl` exposes, and unused so far.

### `2/3` is the `4/7` equivalent — the field the driver depends on

Observed `100008` with the robot idle, and `100028` from the instant a job was
launched, **held unchanged** across station prep, leaving the dock, cleaning, a
manual pause, the drive home and the mop wash on the dock.

That is what makes "docked" separable from "done": at 22:24:24 the robot
reported `status 14` (docked) with `2/3` still `100028`, which is exactly the
case that once fired `task_completed` mid-job on the X20+ and froze the area at
16 m² of a 28 m² run.

**Confirmed end to end on 2026-08-08**, over a full 57 m² vacuum+mop run:
`100028` was set at 07:00:04 and cleared at 08:28:05. Crucially it clears
**while the robot is still driving home** — a minute and a half before it
reaches the dock — so the completion fires on arrival, not on the drop.

Replaying that recorded run through the profile produces exactly one
completion, at 08:29:25, with the full 57 m². The five mid-clean mop rinses
pass through without ever concluding.

### The five states a single run passes through

```
7  station      mop prepared before setting off
4  cleaning     area and time climb here, and ONLY here
20 returning_wash   home mid-clean to rinse the mop      \  five times
7  station          rinsing at the dock                  /   in one run
6  returning    end of job — the task ALREADY reads 100008
2  docked       arrival: this is where completion fires
```

Two readings had to be corrected against this log. Status `4` was taken for
"active but not yet cleaning" and is the cleaning state itself; status `1` was
taken for cleaning and is standby with frozen counters. And `20` was simply
unknown — read as the end of the job it would have cut the run short at 10 m²
of 57.

### Two client bugs this model exposed

- **The robot overwrites the `did` in its reply** with its own numeric device id
  (`1172803803`), identically on every entry. `getProperties` keyed its result
  by `entry.did`, so the whole reply collapsed onto one key and every field read
  `undefined` — with no error. It now keys by request order, cross-checked
  against the entry's `siid`/`piid`. The X20+ echoes the did back, which is why
  this went unnoticed.
- **Structured fields arrive as JSON strings**, not objects (`2/18`, `2/66`).
  Treating `2/66` as an object made every fault read as 0.

---

## Philips Hue Dimmer Switch v3 — RWL022 (driver `hue-dimmer-v3`)

> **Status: paired and confirmed 2026-08-01.** The Zigbee dump reports endpoint
> 1 with `manuSpecificPhilips` (64512) alongside the standard clusters, so the
> custom cluster below is registered and the fingerprint matches.

**Pairing:** hold the small setup button **on the back, next to the battery**
for ~10 s — *not* one of the four front buttons.

| field | value |
|-------|-------|
| `manufacturerName` | `Signify Netherlands B.V.` (also accepting `Philips`) |
| `productId` | `RWL022` |
| endpoint | `1` |
| clusters | `0` basic, `1` power, `3` identify, `4` groups, `6` onOff, `8` level, `4096` touchlink, `64512` **manuSpecificPhilips** |
| bindings | `1`, `6`, `8`, `64512` |

### The buttons do NOT come through standard clusters

The switch sends one manufacturer command, `hueNotification`, on Philips cluster
**0xFC00**, which `zigbee-clusters` does not ship — it is declared in
`app/lib/philips-hue-cluster.js`, with the frame layout taken from
[zigbee-herdsman-converters](https://github.com/Koenkk/zigbee-herdsman-converters)
(`src/lib/philips.ts`, definition for RWL022).

```
hueNotification (command 0x00, server -> client)
  button   uint8    1 = top (I/Hue) · 2 = up · 3 = down · 4 = bottom (O)
  unknown1 uint24
  type     uint8    0 = press · 1 = hold · 2 = press_release · 3 = hold_release
  unknown2 uint8
  time     uint8    climbs while the button is held
  unknown3 uint8
```

Receiving it needs a **BoundCluster** bound to the endpoint — a listener is not
enough for an incoming command.

### The magic write

`configure()` in the Z2M converter writes `genBasic` attribute `0x0031` = `0x000B`
with manufacturer code Signify (`0x100B`). Without it the switch keeps sending
plain on/off and level commands and never emits `hueNotification` — the likely
reason other apps handle this remote poorly.

Here the attribute is declared on the Philips cluster itself (Z2M's own cluster
definition also places `config` at `0x0031`) and written best-effort: patching
the shared `basic` cluster globally would affect every other device in the app,
and some firmwares are already in the right mode.

### `hold` repeats — that is the point

While a button is held the switch re-sends `hold` roughly every 0.8 s. Each
repeat fires the flow again, which is what makes "hold to ramp the volume"
work at all.

---

## MOES Fingerbot Plus — button pusher (driver `fingerbot-plus`)

> **Status: paired and confirmed 2026-08-19** on a `_TZ3210_7vgttna6` unit. The
> mapping below is from `TS0001_fingerbot` in
> [zigbee-herdsman-converters](https://github.com/Koenkk/zigbee-herdsman-converters)
> (`src/devices/tuya.ts`); the endpoint/cluster list matched the interview
> exactly — endpoint 1 came back as `basic(0), groups(4), scenes(5), onOff(6),
> tuya(61184)`, precisely the fingerprint below. Other `_TZ3210_*` variants share
> the same layout; add a variant's `manufacturerName` if it pairs as generic.

| field | value |
|-------|-------|
| `manufacturerName` | `_TZ3210_dse8ogfy`, `_TZ3210_j4pdtz9v`, `_TZ3210_7vgttna6` (confirmed), `_TZ3210_a04acm9s`, `_TZ3210_cm9mbpr1` |
| `productId` | `TS0001` |
| endpoint | `1` |
| clusters | `0` basic, `4` groups, `5` scenes, `6` onOff, `61184` **Tuya EF00** |
| bindings | `6` onOff, `61184` Tuya |

### The press is standard onOff — only config is Tuya

The single fact that makes this device easy: the physical press rides the
**standard `genOnOff` cluster** (the converter uses `fz.on_off` / `tz.on_off`
and exposes `e.switch()`). So `onoff` is a plain `registerCapability` and the
"press" flow action is just `setOn()`. Everything else — mode, stroke limits,
sustain, battery — is a Tuya datapoint on cluster **0xEF00**, which
`zigbee-clusters` does not ship. It is declared in `app/lib/tuya-cluster.js`.

### The EF00 datapoint protocol

One EF00 command body is `[status(1)][transid(1)][dp(1)][type(1)][len(2, BE)][data(len)]`,
and a frame may carry several DP blocks. `len` and the numeric `value` payload
are **big-endian**, where ZCLDataTypes are little-endian — so the DP block is
carried as one opaque `buffer` arg and byte-packed by hand in `tuya-cluster.js`.
The two leading bytes are read here as status+transid; zigbee-herdsman reads
them as one 16-bit sequence — identical on the wire.

DP value types: `0` raw · `1` bool · `2` value (4-byte BE int) · `4` enum (1 byte).

### Datapoint map (from the converter)

| dp | name | type | meaning / range |
|----|------|------|-----------------|
| `0x65` (101) | mode | enum | `0` click · `1` switch · `2` program |
| `0x66` (102) | lower | value | pushed position, 50–100 % (how far the arm presses) |
| `0x67` (103) | delay | value | sustain time, 0–10 s |
| `0x68` (104) | reverse | enum | `0` off · `1` on |
| `0x69` (105) | battery | value | % → `measure_battery` |
| `0x6a` (106) | upper | value | resting position, 0–50 % |
| `0x6b` (107) | touch | bool | on-device touch button |

`mode`/`lower`/`upper`/`delay`/`reverse`/`touch` are Homey **device settings**,
written to the device only on user change (writing `lower`/`upper` moves the arm,
so they are never pushed at startup). They are deliberately **not** synced back
from device reports: the device echoes a config DP the instant it is written, and
pushing that into `setSettings` while `onSettings` is still resolving makes Homey
reject the save — the "I can't change the %" bug. Settings are the source of
truth; the device is only read for battery. `battery` is a capability. The click
is `onoff`, never a datapoint.

**Full DP map** (from kkossev's Hubitat Fingerbot driver, the most complete
reference — the Z2M converter omits several): `0x01` switch · `0x04` battery
(alternate) · `0x65` mode · `0x66` down% · `0x67` sustain · `0x68` reverse ·
`0x69` battery · `0x6a` up% · `0x6b` touch · `0x6c` click count · `0x6d` custom
program · `0x6e` production test · `0x6f` **"sports statistics"** (a press
counter — this is the `dp=111` the `_TZ3210_7vgttna6` unit reports spontaneously,
NOT battery) · `0x70` custom timing. The driver reads battery from `0x69` OR
`0x04`.

**Battery is device-scheduled, not queryable.** The observed unit never answered
`dataQuery` and reported only `0x6f` on its own. Battery (`0x69`/`0x04`) arrives
when the device decides — periodically, often hours apart — and no command
forces it (kkossev's mature driver has no trick for it either). So the battery
tile stays blank until the device's first spontaneous battery report, then
tracks. That is expected, not a fault; the capability is kept because the DP is
real and does eventually arrive.

### Writes MUST use `sendData` (0x04), not `dataRequest` (0x00)

This cost the most time, and the answer was in the converter the whole time: its
`meta.tuyaSendCommand` is **`"sendData"`**. Tuya EF00 has two write commands —
`dataRequest` (0x00, the common one) and `sendData` (0x04) — and this Fingerbot
**only acts on 0x04**. A write sent on 0x00 was accepted by the radio and
silently did nothing: the exact "I set the % to 50 and nothing changes" symptom,
with a log line proving the frame left the coordinator. The frame bytes were
correct all along; only the command id was wrong. Always read
`meta.tuyaSendCommand` and honour it.

### Nothing is received until you use the right command AND catch every report id

Two things had to be right together before a single datapoint came back:

1. **The receive side needs a `BoundCluster`, not just `cluster.onXxx`.** This
   device sends its reports **client→server**, and zigbee-clusters routes those
   to a BoundCluster bound on the endpoint — a plain instance handler
   (`cluster.onDataReport`) only sees server→client frames and stayed silent.
   The driver now binds a `TuyaBoundCluster` AND sets the instance handlers, so
   either direction is caught. (Contrast the Philips dimmer, whose
   `hueNotification` IS server→client and works from the instance handler — the
   direction is per device, so support both.)
2. **The report command id varies by firmware.** Reports arrive as
   `dataResponse` (0x01), `dataReport` (0x02), or the `activeStatusReport`
   pair (0x05/0x06); all carry the same DP body. The driver points every one at
   the same parser.

None of the incoming commands carry a `direction` in the cluster definition:
marking them `SERVER_TO_CLIENT` makes the BoundCluster filter them out (it drops
server→client commands on a client→server frame), which is how the first version
received nothing.

Also send **`dataQuery` (0x03)** at init: a Tuya end-device reports nothing until
asked, so without it the battery and current config never populate.

---

## Imou cameras — Ranger 2C & Cell PT (drivers `imou-ranger2c`, `imou-cellpt`)

> **Status: switches confirmed live 2026-08-08** via `probe/imou/probe.js`
> against the user's real account. The only **cloud** devices in this app —
> see `.env.example` for why (privacy mode, PIR detection and the phone app's
> notification setting exist nowhere but the Imou Open Platform; ONVIF/local
> protocols reach the video stream and motion events, never these settings).

Identity is the channel's `productId`, read from `deviceBaseList` /
`deviceOpenList` — there is no manufacturer/model pair like Zigbee, and no
local fingerprint at all; a driver claims a paired-in-Imou-Life camera by
`productId` at Homey pairing time (`onPairListDevices`), not by anything the
camera itself announces to Homey.

| model | `productId` | confirmed switches | battery |
|---|---|---|---|
| Ranger 2C | `3ARDK43R` | `closeCamera` only | no (mains) |
| Cell PT | `dfY8skkH` | `closeCamera`, `mobileDetect` | yes, `getDevicePowerInfo` |

### The detection toggle is `mobileDetect` — and reading is not enough to prove it

Three candidates answer on a Cell PT, and picking by name gets it wrong twice
over. Settled 2026-08-08 on the caméra buanderie with `probe/imou/sweep.js`,
by diffing full 49-switch dumps across a real on/off cycle rather than
guessing:

| app detection | `alarmPIR` | `mobileDetect` | `motionDetect` |
|---|---|---|---|
| ON | ON | ON | off |
| OFF | off | off | off |

So **`motionDetect` is unrelated** despite the name — it reads `off` even with
detection fully on. And `alarmPIR` tracks the app perfectly on *reads*, which
is exactly what makes it dangerous. Writing tells a different story:

- `setDeviceCameraStatus alarmPIR=true` → `alarmPIR` reads ON, **the app still
  shows detection OFF**. No effect.
- `setDeviceCameraStatus mobileDetect=true` → **the app shows detection ON**,
  and a later manual toggle in the app moves it back.

The app writes both fields together, so a read-only investigation cannot
separate them — `alarmPIR` looks like a perfect match right up until you try
to use it. The driver writes `mobileDetect`. Confirming a switch by reading it
is only half the test; the other half is writing it and checking the phone app.

### An offline camera refuses everything, and that is not evidence

While a camera is offline, every `getDeviceCameraStatus` fails with
`DV1007 Device is offline` — a platform error code, so it superficially
resembles a genuine "this model has no such switch" refusal, and a whole sweep
comes back looking like a camera that supports nothing at all. Hit exactly
this on the Ranger 2C, which had simply been unplugged: 49/49 switches
"refused", read at first as a startling regression.

`sweep.js` classifies `DV1007`/`DV1004`/`SN000` separately as `offline` and
shouts when most of a run lands there. Check `deviceOnline` before trusting
any negative result.

### `deviceOnline` has FOUR states, not two — sleeping is not offline

`onLine` is documented as `0`=offline, `1`=online, `3`=upgrading,
`4`=**sleeping**. The Cell PTs (solar) spend a large share of their time in
`4`: confirmed live on "Caméra entrée" and "Caméra cabanon", both reporting
`onLine="4"` while `getDeviceCameraStatus` answered normally and correctly
(`mobileDetect=ON`, matching the phone app).

The first version of the `alarm_offline` capability checked `onLine === '1'`,
which reads sleeping as offline — wrong on its own terms (the camera is fine),
and compounded by a second bug: the poll used to skip reading every switch
whenever it judged the camera "offline", as an optimisation for the genuinely-
unreachable case. Combined, a solar camera sitting in its normal sleep state
had its switch capabilities frozen for as long as it stayed asleep, which on
these cameras is most of the time — exactly the "toggled from the app, Homey
never shows it" symptom this app tracked down to `alarm_offline` on
2026-08-08. Fixed by decoupling the two: `isOnline()` is now `onLine !== '0'`
(only a literal offline counts), and the poll reads every switch unconditionally
— it no longer gates that on the online flag at all. A switch read that fails
with an `OFFLINE_CODES` error is skipped individually rather than aborting the
whole poll.

The two remaining ideas stand, just cheaper to state now: `alarm_offline`
means the cloud reports the *camera* as down (device stays available in
Homey so flows can still read the flag), whereas `setUnavailable` is reserved
for not reaching the Imou *cloud* at all — and a per-switch `OFFLINE_CODES`
failure no longer counts toward that either, since `alarm_offline` already
explains it.

### The real quota is 30,000 requests/MONTH, not 20,000/day

Several secondary sources (a community Home Assistant integration's own docs,
assorted search results) state a 20,000-calls-per-day limit, and the app was
built around that number at first. The account's own console says otherwise:
**30,000 API requests, 30,000 message pushes, and 2GB of flow storage per
MONTH**, for the whole developer account, renewing on the 1st. That is roughly
two orders of magnitude tighter than 20,000/day — the original 5-minute poll
design (~18 calls/cycle across 5 cameras) would have burned through it in
about 6 days.

Two changes brought routine polling comfortably under the real number:

- **Batch the online check.** `deviceOnline` only takes one device per call,
  but `deviceBaseDetailList` accepts up to 8 and reports the same `status`
  field (`online`/`offline`/`sleep`/`upgrading`) per device. `lib/imou-account.js`
  keeps a short-lived shared cache: whichever camera polls first each cycle
  pays for one batched call, the other 4 reuse it. Confirmed live: one call
  returned all 5 cameras' status (`offline` for the unplugged Ranger 2C,
  `sleep` ×4 for the Cell PTs, at that moment).
- **Decouple the battery read.** It changes slowly by nature, so it is read
  every 6th cycle instead of every cycle (`BATTERY_EVERY`).

Switch reads (`getDeviceCameraStatus`) do NOT batch — confirmed against the
platform docs — so those still cost one call per switch per camera per cycle.
At the resulting default of 20 minutes this comes out to roughly 23,000
calls/month, leaving headroom for writes, pairing, and manual probing without
threatening the free tier. Lowering `poll_interval` multiplies call volume
directly; the account has no slack to spare for a much shorter one.

#### The default lives in `app.json`, not in the constant next to the comment

`DEFAULT_POLL_SECONDS` in `lib/imou-camera-device.js` is only a fallback for a
device with no stored setting — which, for a driver that declares
`poll_interval` in its manifest, is never. The device polls at whatever
`app.json` says.

The two disagreed for a while: the constant (and this document, and the README)
said 1200 s while the manifest still shipped the original **300 s**, so the real
rate was four times the documented one — about **3,000 calls/day** for 5
cameras, i.e. the entire 30,000/month quota in **ten days**. It was invisible
from the code, because every comment describing the cost was written against the
constant.

Per-camera per-cycle cost, to recompute after any change:

| | Ranger 2C | Cell PT ×4 |
|---|---|---|
| `getDeviceCameraStatus` | 1 (`closeCamera`) | 2 each (`closeCamera`, `mobileDetect`) |
| `getDevicePowerInfo` | — | 1 every 6th cycle |
| `deviceBaseDetailList` | 1 per cycle, shared by all 5 | |

= 10.67 calls/cycle for the 5. Times 72 cycles/day (1200 s) = **~770/day**;
times 288 (300 s) = **~3,070/day**. `accessToken` is negligible: the token lasts
3 days and is cached.

Raising the manifest default fixes new pairings only — Homey copies settings
into a device at pair time — so `migratePollInterval()` bumps already-paired
cameras once, and only those still sitting on the exact old 300 s.

### No per-camera push-notification switch exists

The Imou Life phone app clearly has one (per-camera, in each camera's
settings), but the Open Platform does not expose it. Tried and ruled out:

- All five plausible `enableType` candidates (`instantDisAlarm`,
  `periodDisAlarm`, `linkDevAlarm`, `linkAccDevAlarm`, `abAlarmSound`) were
  probed against **every** camera on the account, Ranger 2C included — none
  answered on any of them.
- `setMessageCallback` is the platform's only push-related control, and it is
  **account-wide** (one callback URL for every camera) and capped at 10
  changes/day — unusable as a per-device toggle.
- The reference Home Assistant integration for this API hit the identical
  wall — a user asked for exactly this switch, the maintainer closed it
  [`wontfix`](https://github.com/user2684/imou_life/issues/107).

So this app ships two switches, not three: `privacy_mode` (`closeCamera`) and,
where the model supports it, `motion_detection` (`alarmPIR`). `closeCamera`
stops event generation at the source, which is the closest functional
equivalent to "no notifications" the API allows.

### `listDeviceAbility` refuses on this account

Returns `OP1009 No right, cannot operate` for every device tried, with or
without the optional `apList` param filled in. Not fatal: every switch above
was confirmed a different way — asking `getDeviceCameraStatus` for each
candidate `enableType` directly and keeping the ones that answered rather than
errored. If `listDeviceAbility` ever starts working (a permission scope on the
developer app, most likely), it would be the faster way to re-verify this
table instead of re-running the candidate sweep.

### Account holds 9 devices, not 5

`deviceBaseList`/`deviceOpenList` returned the Ranger 2C, the 4 Cell PT — and
also a doorbell (`productId` `5HHPYSX1`) and three more cameras
(`FKX9UYL4` × 2, `C1KZPLRH` × 1) the user did not ask to adopt. Deliberately
out of scope for both drivers: `onPairListDevices` filters strictly by
`productId`, so these never appear in either driver's pairing list. Revisit if
the user asks to adopt more Imou devices later — their switches are unprobed.

### Battery reading can come back empty, not zero

`getDevicePowerInfo`'s `electricitys[]` sometimes has no entry with
`type: "battery"` at all (seen live on one of the four Cell PT during the
probe) rather than an error or a `0`. Read as "no reading available right
now" (solar charging in progress, most likely) and skipped — writing a bare
`0` in that case would show as "flat" on the tile for no reason.

---

## Somfy Protect home alarm (driver `somfy-alarm`)

> **Status: read + write, both confirmed live** — read since 2026-08-08, write
> (arm/disarm/night mode) since 2026-08-12, all three states confirmed working
> against the real Guest account. No public developer API exists — this talks
> to the same backend the phone app uses, reverse-engineered by the community
> (`Minims/somfy-protect-api`, `Minims/SomfyProtect2MQTT`,
> `jay-d-tyler/homebridge-somfy-protect`). See `lib/somfy-client.js` for the
> endpoints and OAuth details. Arms, disarms and switches night mode — from
> the device tile's alarm-panel widget or the `somfy_set_state` flow action —
> see `lib/somfy-alarm-device.js`.
>
> **The write body field is `status`, not `security_level`.** `GET /v3/site`
> answers with a `security_level` field (that's what `STATE_MAP` reads), but
> `PUT /v3/site/{id}/security` reads a *different* field name on the way in —
> confirmed by `Minims/somfy-protect-api`'s `update_security_level()`
> (`{"status": level.lower()}`), and confirmed the hard way: the first attempt
> sent `security_level` in the body by symmetry with the read side, got a live
> "unknown error" reply from Somfy, and every account permission checked out
> fine — the account was never the problem, the field name was.

### Use a Guest-role secondary account — but know what that does and does not buy

The reference projects recommend an "owner" secondary account. A **Guest**-role
one works for what this app does (it only reads `GET /v3/site`), and is the
right choice — but **not** because it cannot control the alarm. **A Guest can
arm and disarm.** That is by design on Somfy's side: guests are people you let
into the house, so they need to be able to switch the alarm off.

What the Guest role actually restricts is everything around the alarm:
removing or adding devices, changing the site configuration, managing users.
That is the reason to prefer it — leaked Guest credentials cannot dismantle
the installation or lock the owner out, even though they could arm or disarm
it. Least-privilege for *this* integration, not a guarantee of harmlessness.

**A Guest most likely never receives the alarm events.** Every pushed message
lists the profiles it is for. In the samples kept in SomfyProtect2MQTT's source,
`security.level.change` is for `owner, admin, guest, kid`, while
`alarm.trespass`, `alarm.panic`, `alarm.domestic.fire` and `alarm.end` are for
`owner, admin, custom, family, neighbor`: no `guest`. It fits what was seen on
2026-12-28 (state changes arrive, a real alarm did not), but has not been proven
live. To be told when the alarm goes off, the account has to be an owner, at the
price of the restriction above. The Log tab shows every `alarm.*` key received.

Do not write "a Guest account cannot arm or disarm" anywhere: it is false, and
believing it would misjudge the blast radius of a leaked credential.

### `security_level` values, confirmed against the real app

| Somfy `security_level` | Somfy Protect app | Homey `homealarm_state` |
|---|---|---|
| `disarmed` | Off | `disarmed` |
| `partial` | **Night mode** — confirmed live: activating night mode in the app flipped `security_level` from `disarmed` to `partial` | `partially_armed` |
| `armed` | Away (documented, not yet separately observed live) | `armed` |

`alarm.status` (`"none"` at rest) is presumed to be where a triggered
siren/SOS shows, separately from `security_level` — the `/v3/site/{id}/panic`
endpoint the reference clients use to trigger it is a distinct action, not a
fourth arming state. Not yet observed with a real triggered alarm; revisit if
`alarm.status` turns out to carry a different value than expected when it
finally happens for real, since the whole `alarm_generic` capability rests on
that field meaning what it looks like it means.

### There IS a live event websocket — polling is only a safety net

`wss://websocket.myfox.io/events/websocket?token=<access_token>` — the same
OAuth token as the REST API, passed as a **query parameter** (so that URL is a
credential: log the host only, never the full URL). This is what Somfy's own
phone app uses.

Confirmed live 2026-08-08 with `probe/somfy/listen.js`, across three real
state changes made from the phone app:

```
20:33:31 OPEN
         { "key": "websocket.connection.ready" }
20:34:24 { "key": "security.level.change",
           "site_id": "51c7a48a…",           <- matches GET /v3/site
           "security_level": "disarmed" }
         … "partial" and "disarmed" again on two further toggles
```

Latency was about a second. `site_id` is present on every event and matches
the REST site id, which is what makes routing to the right device possible —
worth checking rather than assuming, since `lib/somfy-events.js` drops any
event without it and the failure would have been silent (state only refreshing
at the fallback poll).

Event keys this app acts on: `security.level.change` (carries
`security_level` directly), `alarm.trespass` / `alarm.panic` /
`alarm.domestic.fire` (triggered), `alarm.end` / `alarm.domestic.fire.end`
(cleared). Everything else on the stream is video/device/presence
traffic for hardware not adopted here.

Timings taken from SomfyProtect2MQTT rather than guessed: ping every 15s,
ping timeout 10s, idle-close 1800s, reconnect 5s (this app backs off 5s→60s
instead — a persistent failure usually means Somfy is unhappy, and hammering
an unofficial API through that is the wrong reflex).

**An expired token is rejected outright**, not tolerated: the server replies
`{"key":"websocket.error.token"}` (and a bare-text frame of the same string)
then closes with code `3000 unauthorized`. Hit this by accident on the first
connection attempt with a 4-minute-stale cached token, which validated the
refresh-and-reconnect path before it ever shipped. The one rate limit the
reference projects document is on the **token endpoint** — hence the token
persistence in `lib/somfy-account.js`, and hence the fallback poll being 15
minutes rather than aggressive.

### The websocket owns `alarm_generic`, not the poll

Two sources describe a triggered siren and they are not equally trustworthy.
The websocket keys (`alarm.trespass`, `alarm.panic`, `alarm.end`) are named
unambiguously and come from the same stream whose `security.level.change` was
confirmed live. The REST `site.alarm.status` field has only ever been seen
holding `"none"` — its behaviour during a real siren is a guess.

Letting the 15-minute fallback poll write `alarm_generic` from that guess
creates the worst possible failure: a real alarm raised by an event gets
silently cleared at the next poll, firing a false `somfy_alarm_cleared` while
the siren is still going — and that trigger is exactly what a user would wire
to a Homey Critical Alert. So the poll only touches `alarm_generic` when
`somfy-events.isConnected()` is false. `homealarm_state` has no such caveat
(its REST field is confirmed) and is resynced on every poll.

### `[[device]]` in titleFormatted requires a `capabilities=` filter, not `driver_id=`

Every trigger/condition card here initially used `driver_id=somfy-alarm` (the
pattern the Devialet driver uses) with `[[device]]` in `titleFormatted`, and
`homey app validate` rejected it: `Invalid [[device]] in
flow.conditions['somfy_state_is'].titleFormatted.en`. Isolated by trimming
`titleFormatted` down to literally `"[[device]]"` alone — still failed, so the
problem was the device arg's filter, not the surrounding text. Devialet's own
`driver_id=` cards never put `[[device]]` in their `titleFormatted` (checked:
`devialet_set_source` reads "Set the source to [[source]]", no device token),
so that combination was never actually exercised anywhere else in this app.
Switching every Somfy card to `capabilities=homealarm_state` /
`capabilities=alarm_generic` (the pattern already proven throughout the Imou
and vacuum cards) fixed it immediately. Worth remembering before reaching for
`driver_id=` on any future card that also needs `[[device]]`.

---

## kWh meter — virtual (driver `kwh-meter`)

> **Status: built 2026-08-15 from a spec, not yet run against a real offline
> or deleted source.** No hardware to interview — this driver has no fixed
> model, it pairs to whatever OTHER device's `measure_power` the user picks.
> See `lib/kwh-meter-device.js` and `lib/kwh-meter-account.js`.

### Two assumptions about `homey-api` that need a live check

Both are used to react to a source going offline or being deleted, and both
are structured so that being WRONG degrades the feature rather than breaking
it — see the comments in `lib/kwh-meter-device.js` for exactly what each
guards against.

1. **`device.on('update', ...)` fires when the device's own `available`
   property changes**, e.g. it drops off Wi-Fi. If it never fires, a source
   that is genuinely offline is simply assumed to still be drawing its last
   known wattage forever — `OFFLINE_ZERO_AFTER_MS` never kicks in. Test by
   pulling power on a paired source and watching `errlog` for the "source
   offline" / "source back online" lines from `applyAvailability()`.

2. **`api.devices.on('delete', device)` fires when a device is removed from
   Homey**, used in `lib/kwh-meter-account.js` to freeze a virtual meter the
   moment its source is deleted, rather than waiting for the next time
   something tries to read it. If it never fires, deletion is still caught —
   just later, the next time `connectSource()` runs (app restart) and
   `api.devices.getDevice({id})` rejects. Test by deleting a paired source
   and checking whether "source deleted" or "source unavailable at init"
   shows up in the log, and how long that takes.

Update this entry with the real answer once either has actually been
observed — right now both are "expected, per the documented shape", not
confirmed live, unlike everything else in this file.

(A third candidate — auto-placing a newly paired meter in its source's zone
via `api.devices.updateDevice({ id, device: { zone } })` — was tried and
pulled back out: not worth the undocumented API surface for something a
manual drag handles fine.)

## Petlibro One RFID Smart Feeder — `PLAF301` (driver `petlibro-plaf301`, via `bridge/petlibro`)

Not interviewed by sniffing here yet: the map below is
[smcneece/petlibro-local](https://github.com/smcneece/petlibro-local)'s, built
from captures of the real Petlibro cloud. Add what our own capture shows
(Settings → Petlibro → MQTT capture) as it comes.

| | |
|---|---|
| Serial prefix | `AF06` (ours: `AF0601…`) — the box says `PLAF301` |
| MQTT model in topics | `PLAF301` |
| Firmware seen | 3.0.72 (hw 5.0.0) — ours; 2.0.47 (hw 4.0.0) elsewhere |
| Broker | `mqtt.us.petlibro.com:1883`, plain MQTT 3.1.1, client id = serial |
| DNS | fw 3.0.72 resolves the name (with `8.8.4.4` as fallback DNS — blocked with the rest of its internet); fw 2.0.47 never does a DNS lookup and needs DNAT instead |

Topics `dl/PLAF301/<serial>/device/<channel>/post` (feeder → us) and `.../sub`
(us → feeder). **Observed on ours (fw 3.0.72):** on every connect each feeder
also subscribes to the model-wide `dl/PLAF301/device/broadcast/sub`. The first
bridge build refused it, aedes dropped the connection, and both feeders
reconnected every ~12 s without ever sending a message — a broker must grant
that subscription (and should never answer a feeder's odd subscription by
disconnecting it). Messages are JSON with `cmd`, `ts` (ms), `msgId`, `code` (0 = ok).

| Feeder sends | Meaning | The bridge answers |
|---|---|---|
| `HEARTBEAT` (heart, ~90 s) | `rssi`, `ts` = its clock | clock check, correction by `NTP_SYNC` when > 30 s off and no meal is in the jump |
| `NTP` (ntp) | time request | `NTP` with `calibrationTag`, timezone, offset, next two DST transitions |
| `DEVICE_START_EVENT` (event) | boot, `softwareVersion`, `hardwareVersion` | ack with the same `msgId` |
| `GET_FEEDING_PLAN_EVENT` (event) | asks for its plans | `GET_FEEDING_PLAN_EVENT` `code 0` + plans (empty while none set) |
| `FEEDING_PLAN_SERVICE` (service) | ack of our plans, each `planId` + `syncTime` | marks the schedule acknowledged |
| `GRAIN_OUTPUT_EVENT` (event) | dispense progress; `finished` + `actualGrainNum` | ack echoing `execStep` |
| `WAREHOUSE_DOOR_EVENT` | `barnDoorState`, `triggerType` (`PET_IDENTIFY`) | — |
| `PET_IDENTIFY_EVENT` | `rfid`, `type` NEAR / LEAVE | — |
| `ERROR_EVENT` | `errorCode`; 2032 = lid blocked from closing | — |
| `ATTR_PUSH_EVENT` | `surplusGrain` (food present), `barnDoorState`, `electricQuantity` (%), `powerType` (2 battery, 3 mains), settings | — |

Commands (service/sub): `MANUAL_FEEDING_SERVICE {grainNum}`,
`SWITCH_DOOR_SERVICE {barnDoorState}`, `FEEDING_PLAN_SERVICE {plans}` (replaces
the whole list; `executionTime` "HH:MM" **UTC**, `repeatDay` 1 = Monday,
`grainNum`, `enableAudio`, `audioTimes`, `planId`, `syncTime`, optional
`skipEndTime`), `ATTR_GET_SERVICE`, `ATTR_SET_SERVICE` with one of
`coverOpenMode` (`KEEP_CLOSE` / `CUSTOM` = opens for the tag, closes after
`closeDoorTimeSec` / `KEEP_OPEN`), `coverCloseSpeed` (`FAST`/`SLOW`),
`closeDoorTimeSec` (1..10), `childLockSwitch`, `soundSwitch`, `volume`,
`screenDisplaySwitch` (+ `screenDisplayAgingType`, `screenDisplayInterval` 2),
and `DISPLAY_MATRIX_SERVICE` for the LED text (frames of 5 row bitmasks, 26
columns, 20 frames per message, 140 max).

Behaviour worth remembering: plans do not follow DST on their own (the bridge
re-sends them); the clock does not survive a reboot; every broker restart
reboots the feeder; `powerType` from an `ATTR_GET_SERVICE` reply was only ever
seen as mains, so only pushes are trusted for it.

### Observed on our two units (fw 3.0.72 and 3.0.47, hw 5.0.0)

- `GRAIN_OUTPUT_EVENT` carries the **msgId of the `MANUAL_FEEDING_SERVICE`**
  that started it, plus `type` (2 for a manual feed), `expectGrainNum` and
  `actualGrainNum`. The bridge matches manual feeds by that msgId.
- A feed requested while another is dispensing is refused: `ERROR_EVENT`
  `errorCode 2002`, a `GRAIN_OUTPUT_EVENT` finished with `actualGrainNum 0`, and
  the command's reply with `code 2002`. Not a fault, not an empty meal — the
  first build reported both.
- `actualGrainNum` reported 1 for each 1-portion feed throughout; whether it
  ever reports 0 on an empty hopper is still unknown.
- Lifting the hopper off sends nothing at all: `surplusGrain` stays `true`.
- `powerType` is **1** with no batteries fitted (`electricQuantity 0`,
  `powerMode 1`) — neither of the documented 2 (battery) / 3 (mains).
- A tag in range re-opens the lid at once (`WAREHOUSE_DOOR_EVENT`,
  `triggerType PET_IDENTIFY`, with the `rfid`), so a "close" from the app
  seems to fail while the cat sits in front.
- Extra messages, ignored by the bridge: `DIAG_LOG_REPORT_EVENT` (network
  diagnostics, incl. the DNS servers in use), `DEVICE_LOG_REPORT_EVENT`
  (sensor/IO log), `MACHINE_INFRARED_EVENT`. Each feeder also subscribes to
  `dl/PLAF301/device/broadcast/sub`. `DEVICE_START_EVENT` comes 2-3 times per
  boot, and the clock is minutes off after a power cycle (165-3194 s seen).

## Petkit Pura Max 2 — T4 (driver `petkit-t4`, firmware KrustyLeBot/esphome-petkit-t4)

Not a stock-protocol driver: the box is reflashed with our ESPHome fork, so the
"fingerprint" is the firmware's entity list. Homey addresses entities by
**name** through the web_server v3 API (ESPHome 2026.x: `POST /<domain>/<name>/<action>`,
`GET /events` with `{ id: "<domain>/<name>", value, state }`; `number` values
arrive as strings).

| Read by the driver | Written by the driver |
|---|---|
| `switch/Clean`, `switch/Maintenance`, `switch/Auto Clean`, `switch/Block Movement` | `switch/Clean`, `switch/Auto Clean`, `switch/Block Movement`, `switch/Quiet Hours` |
| `binary_sensor/Pet Inside`, `Tray Full`, `Motor Error`, `MCU Link Lost`, `Clean Pending`, `In Quiet Hours` | `button/Level`, `button/Bin Emptied` |
| `sensor/Visit Count` (published last, the "a visit was recorded" signal), `Last Visit Weight`, `Last Visit Duration`, `Pet 1/2 Visits Today`, `Waste Collected` | `number/Pet 1/2 Min/Max Weight`, `Clean After`, `Min Clean Interval`, `Tray Capacity` |
| `text_sensor/Last Visit Pet`, `Motor Error Reason` | `text/Pet 1/2 Name`, `Quiet Hours Start/End` |

Also written: `switch/Auto Deodorize`, `switch/Intense Deodorize`, `switch/Child Lock`,
`text/Deodorize Times`, `button/Deodorize`; read: `text_sensor/Last Deodorize`
then `sensor/Deodorize Count` (published last).

**K3 smart spray** (BLE, from the stock ESP32 strings: `brmg_k3_*`, `s_chk_spray`,
`DEODOR_ACTION`): the stock box is the K3's GATT client. Protocol from
sergey-akhmineev/PetKit-Smart-Spray: write on `0000aaa2` (service `0000aaa0`)
`fafcfdd501000000fb` (init), `fafcfd56010108000000<secret>fb` (auth, secret
from the Petkit cloud), `fafcfddc010a02000103fb` (spray ~10 s). Liquid level
and battery: not decoded.

Ours: SN `…T4…` (2025-09), stock firmware v1.652. Stock features the fork does
not cover: K3 liquid/battery, cleaning variants (deep clean, waste saving,
waste covering, continuous rotation), multi-pet beyond weight ranges.

## Fulli toll badge (driver `fulli-badge`)

> No API: the customer area is a Drupal site, sign-in is Keycloak. Observed live
> 2026-12-28 in a browser.

| Step | Request |
|---|---|
| Start | `GET https://www.fulli.com/customer/login` → 302 to `sso.aprr.fr` (realm `Clients`) |
| Customer number | `POST` the `kc-form-identifier` form, field `identifier` |
| Password | `POST` the `kc-pass-form` form, field `password` → redirects back to fulli.com |
| Read | `GET /customer-space/registration-plate`, one form per badge |
| Write | `POST` the same URL with every field of that form |

- Plate form fields: `hidden_product_number` (the badge), `plate_element[registration]`,
  `plate_element[registration_country]` (`250` = France), `op`, `form_build_id`,
  `form_id`, `form_token`. The tokens change on every page load, so always submit
  the form that was just read.
- Signed out, the plate page redirects through `/customer/logout` to the home page
  with a 200: **no plate form** is the only sign that the session is gone.
- Both sign-in pages load the FriendlyCaptcha script, but neither contained its
  widget. Signing in with an e-mail address sends a code; the customer number does not.
- Not observed yet: the redirects after the password, the session's lifetime, and an
  account with several badges.

---

## ShutterDock — homemade dock for two shutter remotes (driver `shutterdock`)

> **Status: not interviewed yet.** The identity below is what our own firmware
> (`devices/ShutterDock`) declares; confirm it with the Zigbee dump after pairing.

| field | value |
|-------|-------|
| `manufacturerName` | `Zigbidouille` |
| `productId` (modelId) | `ShutterDock` |
| device type | router (mains-powered) |
| **ep1** / **ep2** | shutter 1 / shutter 2 — `windowCovering` (258), plus basic (0), identify (3), groups (4), scenes (5) |

Only `upOpen` and `downClose` do anything. `stop` is accepted and ignored, and the
position attributes keep their default values: they mean nothing.
