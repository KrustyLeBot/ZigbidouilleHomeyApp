# reolink-bridge

The local home of what Reolink cameras upload by FTP: a timeline web page per camera with a live view, and an
authenticated API for the Homey app and a mobile app. No cloud, no Reolink account.

```
cameras --FTP--> <CAMERAS_DIR>/<camera>/<date>/*.jpg|*.mp4
                       |
                 reolink-bridge: pairs photo + clip, announces the new ones
                       |
          web page (timeline)  +  API / websocket for Homey
```

The folders are the database: nothing is imported or copied. A **camera** is a sub-folder of `CAMERAS_DIR`, and
its name is the camera's id everywhere (page, API, Homey). A camera listed in neolink's `config.json` is a camera too,
folder or not: one left in live-only mode (no FTP) shows up with an empty history, with its live view, health check
and alarm profile like the others.

### Adding a camera

1. Give it a fixed IP (DHCP lease) and, if it uploads, its FTP settings below, with its name as the remote directory.
2. Add it to neolink's `config/config.json` under **that same name** (IP, UID, password), and restart neolink.
3. Nothing to change in the bridge: it picks the camera up from neolink within 5 minutes, and from its folder at its
   first upload. Without FTP there are no clips and no motion notifications, only the live view and the health check.

## Why FTP

A battery camera sleeps. What it does on its own, when its PIR fires, is wake up and upload: first a JPG, a few
seconds later the MP4. Uploading to an FTP server on the LAN works with the
internet cut. Both Reolink and this bridge stay local.

## Install (Synology)

1. Copy `docker-compose.yml` to `/volume1/docker/reolink-bridge/`, and `.env.example` to `.env` next to it.
   Fill it in. `CAMERAS_DIR` is created by hand and owned by `PUID:PGID`.
2. Set the login in `.env`: `BRIDGE_USERNAME` / `BRIDGE_PASSWORD`. It is **the** login, set in this one place: the
   web page, the API (Homey, mobile app) and neolink's admin account all use it (neolink needs the password itself,
   which a hash cannot give, hence the environment rather than an htpasswd file). More users of the page and API
   can go in an optional `auth/htpasswd` (bcrypt):
   ```
   docker run --rm -i httpd:2.4-alpine htpasswd -inB -C 10 <user> >> auth/htpasswd   # type the password, Enter
   ```
3. `docker-compose up -d`. The page is on `http://<nas>:8686`.

### Each camera (Reolink Client or app, Surveillance, FTP)

| Field | Value |
|---|---|
| FTP Server / Port | the host's LAN IP / `21` |
| Username / Password | `FTP_USER` / `FTP_PASS` |
| Remote Directory | **the camera's name** (a folder name: it becomes the camera's id) |
| Subfolder generation rule | `YYYY-MM-DD` (the `YYYY/MM/DD` nesting some firmware produces works too) |
| Upload | Video & Image |

Also set the camera's time zone and date: its file names carry its own clock. The bridge only uses those stamps to
pair a photo with its clip, and shows the time the file reached the disk instead.

## Live view (neolink)

A battery camera speaks only Reolink's own protocol (Baichuan, over UDP), and has no RTSP of its own. The
`reolink-neolink` service ([neolink.net](https://github.com/borexola/neolink.net)) speaks it, wakes a sleeping camera
when someone opens its stream, and serves the stream as fragmented MP4 over a websocket. The bridge relays that stream
behind its own login, so neolink is never exposed: only the bridge is.

- neolink's `config/config.json` lists each camera under **the same name as its FTP folder**, with its IP, UID and
  password (the camera's credentials stay there, nowhere else). It needs `network_mode: host` for UDP.
- Set `NEOLINK_URL` (neolink's web port, by the host's LAN IP: the bridge is not on the host network). neolink's API
  is open until an admin account exists, and the first visitor may create it: on its first contact the bridge creates
  that admin with its own login (`BRIDGE_USERNAME` / `BRIDGE_PASSWORD`), then signs in with it.
- neolink's own RTSP server is not used: bind it to the loopback (`"bind": "127.0.0.1"`, with `"web_bind":
  "0.0.0.0"` for its web port) and leave its RTSP `users` out, so there is no second password to keep in step.

## Web page

`/` after a login form (a session cookie). The camera list, then one camera: a live player on top (the latest photo
with a play button; the camera is only contacted when play is pressed, and pausing ends the stream, see above) and
its events newest first, grouped by day, one row each with its photo; a click plays the clip in
place. French only.

For access from outside, put it behind the Cloudflare tunnel (`http://reolink-bridge:8686` on the `tunnel` network)
with Cloudflare Access in front: the login stays the second lock. Websockets and streamed responses pass through the
tunnel as they are.

## API

For the Homey app and the mobile app. Every route except `/health` and the login needs a login: **HTTP Basic** with
the bridge's login (or a user of `htpasswd`), or the session cookie of the web page. JSON in UTF-8, paths relative
to the bridge's root. A
client behind Cloudflare Access also sends its service token headers (`CF-Access-Client-Id`, `CF-Access-Client-Secret`):
Cloudflare checks them, the bridge never sees a difference.

| Route | |
|---|---|
| `GET /health` | `{ ok, version, cameras }`, no login |
| `GET /api/cameras` | `{ cameras: [camera] }` |
| `GET /api/cameras/<id>/events?limit=50&before=<ms>` | `{ camera, events: [event] }`, newest first |
| `GET /media/<path>` | a photo (`image/jpeg`) or clip (`video/mp4`), with byte ranges (`Range`, 206) |
| `GET /api/cameras/<id>/live.mp4?stream=main\|sub` | the live view as one progressive fragmented MP4 |
| `WS /api/live?camera=<id>&stream=main\|sub` | the live view as neolink sends it (for MSE in a browser) |
| `WS /api/cameras/<id>/talk` | two-way talk: microphone PCM to the camera speaker |
| `GET /api/cameras/<id>/pir` | the motion sensor switch, read on the camera now (wakes it) |
| `POST /api/cameras/<id>/pir` | `{ "enabled": true\|false }`: switch it, then read it back from the camera |
| `GET /api/cameras/<id>/controls` | what the camera can do from its live view (pan/tilt, presets, light...) |
| `POST /api/cameras/<id>/ptz\|light\|preset\|patrol\|guard` | one camera command (JSON body, see below) |
| `GET /api/guard` | the alarm app's state: level, profiles, health of each camera (see below) |
| `POST /api/guard` | `{ "level"?, "profiles"? }`: the alarm level and the cameras' profiles, from the alarm app |
| `GET /api/notifications?after=<seq>` | `{ last, notifications: [notification] }`: those sent after `seq` (the last 100 are kept) |
| `POST /api/cameras/<id>/test` | `{ "kind": "motion"\|"battery"\|"unreachable" }`: sends that notification as a test (`test: true`; motion carries the camera's latest event) |
| `POST /api/health/check` | `{}` or `{ "camera": "<id>" }`: runs the health check now (answers `202` at once) |
| `GET /api/log?limit=200` | the bridge's own log |
| `WS /api/events` | `hello`, then `event` messages |

A **camera**:

```
{ "id": "Garden", "name": "Garden", "events": 42,
  "latest": event | null, "snapshot": "/media/.../x.jpg" | null,
  "live": true,                       // a live view is configured (NEOLINK_URL)
  "online": true, "asleep": true,     // neolink's view, null when neolink is off or does not know the camera
  "battery": 87, "charging": false,   // percent; null when unknown
  "pir": { "enabled": true, "readAt": 1766180000000 } | null,   // last PIR read on the camera, see below
  "health": { "reachable": true, "lastContact": <ms>, "checkedAt": <ms>, "error": null } | null,   // null before the first check
  "features": { "pir": true, "privacy": false, "battery": true } | null,   // what it can do, null until a check saw it
  "profile": { "notify": ..., "pir": ..., "privacy": ... } | null }        // as the alarm app sent it
```

An **event** (one detection: a photo, then its clip):

```
{ "id": "Garden/20261219073215", "camera": "Garden",
  "time": 1797702735000,              // ms since epoch: when the file reached the disk
  "photo": "/media/Garden/2026/12/19/Garden Cam_00_20261219073215.jpg" | null,
  "video": "/media/Garden/2026/12/19/Garden Cam_00_20261219073212.mp4" | null,   // null until it arrives
  "videoSize": 1236992 }
```

The clips are the camera's own MP4 (H.264 on the cameras seen so far, a few MB): play `video` directly, a player
that sends `Range` can seek. Pagination: pass the oldest `time` you have as `before`.

**Live view.** `stream` is `main` (full resolution, the default) or `sub` (lower resolution). Opening it wakes a
sleeping battery camera, which takes a few seconds; there is nothing to stop: closing the connection ends it, and the
camera goes back to sleep on its own.

- `GET /api/cameras/<id>/live.mp4`: `200 video/mp4`, streamed (chunked) for as long as the client reads: the init
  segment, then fragments, as produced by neolink (no re-encoding, one small fragment per frame, starting on a
  keyframe). Header `X-Video-Codec` gives the codec string (`avc1...` or `hvc1...`); `X-Audio` is `aac` when the
  camera's sound is in the stream (second track), `none` otherwise. A player should start after a short buffer
  (well under a second: in ExoPlayer, a small `bufferForPlaybackMs`), as the stream is live. Plays in ExoPlayer, VLC, or a `<video>` element. If the camera does not wake within
  25 s: `503 { "error": "..." }` and no video. Unknown camera: `404`. neolink unreachable: `502`.
- `WS /api/live`: a JSON text message `{ "type": "init", "mime": "video/mp4; codecs=\"...\"", "codec", "width",
  "height", "audio" }`, then binary messages: the init segment, then fragments (feed them to a `SourceBuffer` with
  that `mime`). Closed with code `4000`-`4002` and a reason when the camera does not wake or neolink fails.
- `WS /api/cameras/<id>/talk`: send one text message `{ "sampleRate": 48000 }` (the microphone's rate), then binary
  messages of raw 16-bit little-endian mono PCM at that rate (e.g. 20-100 ms each), until you close the socket.
  Closed with code `4000`-`4002` and a reason: `talk busy` (someone else is talking), `talk unsupported` (the
  camera has no speaker), `camera offline`, or neolink's talk switch being off. Needs `"ui": { "talk": true }` in
  neolink's `config.json`.

**PIR (motion sensor) switch** (through neolink). Always read on the camera itself, never from a cache:

- `GET /api/cameras/<id>/pir` wakes the camera if it sleeps (a few seconds), reads its switch and answers
  `{ "enabled": true, "readAt": <ms> }`. Call it when a live view opens (the camera is awake then anyway).
- `POST /api/cameras/<id>/pir` with `{ "enabled": false }` (JSON) wakes the camera, switches it, reads it back and
  answers the same shape: `enabled` is what the camera holds after the write.
- `GET /api/cameras` gives each camera's `pir`: `{ "enabled", "readAt" }` from the last of those reads (also
  refreshed for free when a camera sends a photo, since it is awake then), or `null` if never read. A list must not
  call `GET .../pir` for every camera: it would wake them all. Show `readAt` with it.

**Camera controls** (through neolink). Ask for them once the live picture shows (the camera is awake then):

```
GET /api/cameras/<id>/controls
{ "online": true,
  "ptz": true,                         // pan/tilt: show the arrows
  "light": { "on": false } | null,     // null: no light; on null: state unknown
  "talk": true, "doorbell": false,
  "presets": [ { "id": 0, "name": "Centre" } ],   // saved positions
  "patrols": [ { "id": 0, "name": "Ronde" } ],    // patrols saved in the Reolink app
  "guard": { "enabled": true, "timeout": 60 } | null }   // default position, returned to after <timeout> s
```

`online: false`: the camera is asleep, ask again during a live view. Commands are `POST` with a JSON body
(`Content-Type: application/json` required; a browser request from another site is refused), answer
`200 { "ok": true }` or an error:

| Path | Body |
|---|---|
| `ptz` | `{ "command": "up\|down\|left\|right\|stop", "speed": 1-64 }` (send `stop` when the button is let go) |
| `light` | `{ "on": true\|false }` |
| `preset` | `{ "id": 0-63 }` goes there; `{ "id": 0-63, "name": "Gauche", "save": true }` saves the current position |
| `patrol` | `{ "id": 0-63, "run": true\|false }` |
| `guard` | `{ "action": "set" }` makes the current position the default one, `{ "action": "go" }` goes back to it; also `"enabled": true\|false`, `"timeout": 10-300` (seconds before returning) |

Patrols themselves (which positions, how long) are set in the Reolink app: the camera stores them.

The light goes through neolink's own rule, the one its Home Assistant bridge and emergency mode use: a white LED with
an HTTP API (mains cameras such as Lumus/Elite) is switched there, any other floodlight or spotlight through the LED
state's `lightState`. On the battery Solar Floodlight Cam that second path answers OK and lights nothing: the manual
on/off the Reolink app sends (Baichuan msg 288, `FloodlightManual`) exists in neolink's code but no API, MQTT or
emergency path calls it yet (checked on neolink.net 1efbdba, 2026-12-23). An `http_address` does not help a battery
camera, which runs no HTTP server. Fixing it takes a neolink change, not a bridge one.

Errors are `{ "error": "<message>" }` with `401` (no or wrong login), `404` (unknown), `502`/`503` (live view
unavailable).

**Event websocket** (`/api/events`, used by Homey):

```
{ "type": "hello", "version": "0.1.0", "cameras": [camera] }
{ "type": "event", "phase": "photo", "camera": "<id>", "event": {...} }   // the photo landed, the clip is coming
{ "type": "event", "phase": "clip",  "camera": "<id>", "event": {...} }   // the clip landed (same event id)
```

```
{ "type": "notification", "notification": notification }   // for the alarm app, see below
```

The `hello` message also carries `level` (null until the alarm app sent one) and `lastNotification` (a `seq`).

A file is announced only once it has stopped growing, and nothing already on the disk at start-up is announced.

## Alarm app: health, profiles, notifications

For the alarm app (Cerbere), all on the LAN, nothing through a cloud.

**Health check.** Two minutes after start-up, then every 3 hours, the bridge wakes each camera that neolink knows, one
at a time, and reads its battery (when it has one) and what it can do. A camera that does not wake is tried again 5
minutes later; still nothing, and it is *unreachable*: one notification, then nothing more until it answers again
(a check, or a photo it sends), which sends one more. A battery at or under `LOW_BATTERY` % (20) and not charging
sends one notification, and the next one only after it went back above that plus 5.

**Profiles.** Each camera has three switches, each `"always"`, `"never"` or one boolean per alarm level
`{ "disarmed", "night", "armed" }`, or left out (not managed: the bridge never touches it):

```
POST /api/guard
{ "level": "disarmed" | "night" | "armed",
  "profiles": { "<camera>": { "notify": "always",
                              "pir": { "disarmed": false, "night": true, "armed": true },
                              "privacy": "never" } } }
```

- `notify`: whether its detections send a notification (no profile: they do, unless the alarm is disarmed);
- `pir`: its motion sensor;
- `privacy`: its privacy mode (dark: no video, no detection), only on a camera that has one.

All fields are optional; `profiles` replaces all the previous ones, `set` (same shape) only the cameras it names.
The response, and `GET /api/guard`, is the state: `{ level, levelAt, profilesAt, lowBattery, healthEveryHours,
lastNotification, cameras: { <id>: { health, features, profile, applied } } }`. `profilesAt` is null when no profile
came since start-up: the app then sends its own copy back. Every change goes out as `{ "type": "guard", "guard":
state }` on the event websocket. The web page shows the same profile as a matrix on each camera's page (rows: PIR,
privacy mode if the camera has one, notifications; columns: the three alarm levels). On each change the bridge switches the cameras
that differ from what they should hold (waking them), leaving privacy mode before switching the PIR and entering it
after. A camera that does not answer is tried again every 10 minutes, and as soon as it sends a photo. A switch made by
hand (web page, the app's live view) stays until the next change. The Homey app's PIR flow card no longer switches
anything: a PIR request without a `User-Agent` (Homey's) is answered `{ "enabled": <as asked>, "ignored": true }`
and the camera is left alone, so the PIR follows the alarm app only. They are saved in `/data/guard.json` (level, profiles, open health alerts, last
notification seq) when `./data` is mounted there, owned by `PUID:PGID`. Without that folder they live in memory, and
the app sends its copy back on its next connection. Either way the app sends its level on each connection, and a
camera already in the right state is not woken for it.

**Notifications** (`notification` on the event websocket, and `GET /api/notifications?after=<seq>` for the ones
missed while disconnected):

```
{ "seq": 1797702735001,            // keeps growing, also across restarts
  "time": <ms>, "kind": "motion" | "unreachable" | "reachable" | "battery" | "test",
  "camera": "<id>", "title": "<id>", "text": "Mouvement détecté",
  "event": event | null,           // motion and test: the photo, and the clip (null until it arrives: fetch the
                                   // camera's events by event.id later)
  "battery": 18, "lastContact": <ms> }   // battery / unreachable only
```

The web page has three test buttons under each camera and in its profile: detection (kind `test`, with the latest clip),
low battery (cameras with a battery) and lost connection. They only send the notification, nothing else changes.

## Settings

| Variable | Default | |
|---|---|---|
| `CAMERAS_DIR` | `/cameras` | the root the cameras upload under |
| `HTPASSWD_FILE` | `/auth/htpasswd` | optional extra users: bcrypt (`-B`) or `{SHA}` hashes |
| `HTTP_PORT` | `8686` | |
| `NEOLINK_URL` | none | e.g. `http://192.168.1.10:8655`; no live view without it |
| `BRIDGE_USERNAME` / `BRIDGE_PASSWORD` | none | the login of the page and API, and neolink's admin account |
| `STATE_FILE` | `/data/guard.json` | where the alarm profiles are kept; its folder must be mounted, else memory only |
| `LOW_BATTERY` | `20` | percent: at or under it, a "low battery" notification |
| `LOG_LEVEL` | `info` | `debug` for more |

## Develop

```
npm ci
npm test
```
