# reolink-bridge

The local home of what Reolink cameras upload by FTP: a timeline web page per camera, and an authenticated
API plus event websocket for the Homey app. No cloud, no account.

```
cameras --FTP--> <CAMERAS_DIR>/<camera>/<date>/*.jpg|*.mp4
                       |
                 reolink-bridge: pairs photo + clip, announces the new ones
                       |
          web page (timeline)  +  API / websocket for Homey
```

The folders are the database: nothing is imported or copied. A **camera** is a sub-folder of `CAMERAS_DIR`, and
its name is the camera's id everywhere (page, API, Homey).

## Why FTP

A battery camera sleeps, and nothing on the network can wake it. What it does on its own, when its PIR fires, is
wake up and upload: first a JPG, a few seconds later the MP4. Uploading to an FTP server on the LAN works with the
internet cut. Both Reolink and this bridge stay local.

## Install (Synology)

1. Copy `docker-compose.yml` to `/volume1/docker/reolink-bridge/`, and `.env.example` to `.env` next to it.
   Fill it in. `CAMERAS_DIR` is created by hand and owned by `PUID:PGID`.
2. Make the login, as for the other bridges:
   ```
   mkdir auth
   docker run --rm -i httpd:2.4-alpine htpasswd -inB -C 10 <user> > auth/htpasswd   # type the password, Enter
   ```
   Every user of the file may log in. The file is read again when it changes.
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

## Web page

`/` after a login form (a session cookie). The camera list, then one camera: its events newest first, grouped by
day, one row each with its photo; a click plays the clip in place. French only.

For access from outside, put it behind the Cloudflare tunnel (`http://reolink-bridge:8686` on the `tunnel` network)
with Cloudflare Access in front: the login stays the second lock.

## API (Homey)

Every route except `/health` and the login needs a login: HTTP Basic with a user of `htpasswd`, or the session cookie.

| Route | |
|---|---|
| `GET /health` | `{ ok, version, cameras }`, no login |
| `GET /api/cameras` | `{ cameras: [{ id, events, latest, rtsp }] }` |
| `GET /api/cameras/<id>/events?limit=50&before=<ms>` | `{ camera, events: [...] }`, newest first |
| `GET /media/<path>` | a photo or clip, with byte ranges |
| `GET /api/log?limit=200` | the bridge's own log |
| `WS /api/events` | `hello`, then `event` messages |

An **event** is `{ id, camera, time, photo, video, videoSize }`: `time` is in ms, `photo` and `video` are
`/media/...` paths, `video` is `null` until the clip has arrived. The websocket sends:

```
{ "type": "hello", "version": "0.1.0", "cameras": [...] }
{ "type": "event", "phase": "photo", "camera": "<id>", "event": {...} }   // the photo landed, the clip is coming
{ "type": "event", "phase": "clip",  "camera": "<id>", "event": {...} }   // the clip landed (same event id)
```

A file is announced only once it has stopped growing, and nothing already on the disk at start-up is announced.

`rtsp` is `RTSP_URL_TEMPLATE` with `{camera}` replaced, for the live stream (a neolink.net server wakes a
battery camera when someone watches it).

## Settings

| Variable | Default | |
|---|---|---|
| `CAMERAS_DIR` | `/cameras` | the root the cameras upload under |
| `HTPASSWD_FILE` | `/auth/htpasswd` | bcrypt (`-B`) or `{SHA}` hashes |
| `HTTP_PORT` | `8686` | |
| `RTSP_URL_TEMPLATE` | none | e.g. `rtsp://host:8654/{camera}/mainStream` |
| `NEOLINK_URL` | none | neolink's web port by the host's LAN IP, e.g. `http://192.168.1.10:8655`. Enables the live view on the web page: the bridge relays neolink's fragmented-MP4 websocket (`/api/live?camera=<id>&stream=main\|sub`) behind its own login. Keep neolink's port 8655 LAN-only (it has its own, separate accounts). |
| `LOG_LEVEL` | `info` | `debug` for more |

## Develop

```
npm ci
npm test
```
