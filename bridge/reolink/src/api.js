'use strict';

// The two faces of the bridge, on one port:
//
// - the web page (/): a camera list, then a timeline of clips per camera;
// - the Homey-facing API: JSON, media files, and one websocket that pushes
//   every new photo and clip as it lands.
//
// Everything except /health and the login page requires a login from the
// htpasswd file, given either way:
// - HTTP Basic, sent up front (Homey, curl, scripts), API, media and websocket;
// - a session cookie from the /login form (a browser), see sessions.js.
// No WWW-Authenticate header is ever sent, so a browser never shows its native
// Basic popup: the page goes to /login instead.
//
// Plain HTTP on the LAN. Behind the Cloudflare tunnel the login is the second
// lock, Cloudflare Access is the first.

const fs = require('fs');
const path = require('path');
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const log = require('./log');
const { Sessions } = require('./sessions');

const MAX_BODY = 16 * 1024;
const PAGE = fs.readFileSync(path.join(__dirname, 'web', 'index.html'));
const LOGIN_PAGE = fs.readFileSync(path.join(__dirname, 'web', 'login.html'), 'utf8');
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; "
    + "img-src 'self'; media-src 'self' blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
const HTML_HEADERS = { ...SECURITY, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
const PING_MS = 30000;

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function redirect(res, location, headers = {}) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', ...headers });
  res.end();
}

function loginPage(res, error) {
  res.writeHead(error ? 401 : 200, HTML_HEADERS);
  res.end(LOGIN_PAGE.replace('<!--ERROR-->', error || ''));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Behind a reverse proxy every request comes from the proxy: rate-limit on the
// address it forwards instead.
function clientAddress(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
}

const mediaUrl = (rel) => `/media/${rel.split('/').map(encodeURIComponent).join('/')}`;

function startApi({ port, htpasswd, library, version, neolink = null, guard = null, liveWaitMs = 25000 }) {
  const sessions = new Sessions();
  const authenticate = (req) => htpasswd.checkHeader(req.headers.authorization) || sessions.user(req);

  const eventJson = (e) => ({
    id: e.id,
    camera: e.camera,
    time: e.time,
    photo: e.photo ? mediaUrl(e.photo) : null,
    video: e.video ? mediaUrl(e.video) : null,
    videoSize: e.videoSize,
  });
  const pirState = new Map(); // camera id -> { enabled, readAt (ms) }
  const pirRead = (id, value) => {
    const entry = { enabled: value.enabled, readAt: Date.now() };
    pirState.set(id, entry);
    if (guard) guard.notePir(id, value.enabled);
    return entry;
  };
  // `state` is neolink's view of the camera (online, asleep, battery), when
  // neolink runs and knows it under the same name as the camera's folder.
  const cameraJson = (c, state) => {
    const g = guard ? guard.cameraState(c.id) : null;
    const health = g && g.health;
    return {
    id: c.id,
    name: c.id,
    events: c.events,
    latest: c.latest ? eventJson(c.latest) : null,
    snapshot: c.latest && c.latest.photo ? mediaUrl(c.latest.photo) : null,
    live: Boolean(neolink),
    online: state ? state.online : null,
    asleep: state ? state.asleep : null,
    // neolink's last reading, else the health check's
    battery: state && state.battery !== null ? state.battery : health ? health.battery : null,
    charging: state && state.battery !== null ? state.charging : health ? health.charging : null,
    // the PIR switch as last read ON THE CAMERA, and when: reading it again
    // would wake a battery camera, so a list shows this, the live view reads fresh
    pir: pirState.get(c.id) || null,
    // the health check (null until the first one) and what the camera can do (null: not known yet)
    health: health ? { reachable: health.reachable, lastContact: health.lastContact, checkedAt: health.checkedAt, error: health.error } : null,
    features: g ? g.features : null,
    profile: g ? g.profile : null,
    };
  };
  const notificationJson = (n) => {
    const { event, ...rest } = n;
    return { ...rest, event: event ? eventJson(event) : null };
  };
  const cameraStates = async () => (neolink ? neolink.status() : new Map());

  // GET /media/<relative path>, with Range support: a browser must be able to
  // seek in a clip, and iOS refuses to play a video that cannot be ranged.
  const serveMedia = (req, res, rel) => {
    const media = library.media(rel);
    if (!media) return send(res, 404, { error: 'not found' });
    const headers = {
      'Content-Type': media.type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    };
    let start = 0;
    let end = media.size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), end);
      } else {
        start = Math.max(media.size - Number(range[2]), 0);
      }
      if (start > end || start >= media.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${media.size}` });
        return res.end();
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${media.size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(media.full, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    return stream.pipe(res);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://bridge');
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, version, cameras: library.cameras().length });
    }
    if (url.pathname === '/login') {
      if (req.method === 'GET') return sessions.user(req) ? redirect(res, '/') : loginPage(res);
      if (req.method === 'POST') {
        const address = clientAddress(req);
        if (sessions.blocked(address)) {
          log.warn('api', `login refused from ${address}: too many failures`);
          return loginPage(res, 'Trop d’essais. Réessayez dans quelques minutes.');
        }
        let form;
        try {
          form = new URLSearchParams(await readBody(req));
        } catch (err) {
          return loginPage(res, 'Requête invalide.');
        }
        const username = form.get('username') || '';
        if (!htpasswd.verify(username, form.get('password') || '')) {
          sessions.failed(address);
          log.warn('api', `failed login for "${username.slice(0, 64)}" from ${address}`);
          return loginPage(res, 'Identifiant ou mot de passe incorrect.');
        }
        sessions.succeeded(address);
        log.info('api', `${username} logged in from ${address}`);
        return redirect(res, '/', { 'Set-Cookie': sessions.cookie(sessions.create(username), req) });
      }
    }
    if (req.method === 'POST' && url.pathname === '/logout') {
      sessions.destroy(req);
      return redirect(res, '/login', { 'Set-Cookie': sessions.clearCookie(req) });
    }
    const user = authenticate(req);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      if (!user) return redirect(res, '/login');
      res.writeHead(200, HTML_HEADERS);
      return res.end(PAGE);
    }
    if (!user) return send(res, 401, { error: 'authentication required' });

    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname.startsWith('/media/')) {
      let rel;
      try {
        rel = decodeURIComponent(url.pathname.slice('/media/'.length));
      } catch (err) {
        return send(res, 400, { error: 'bad path' });
      }
      return serveMedia(req, res, rel);
    }
    if (req.method === 'POST' && (url.pathname === '/api/guard' || url.pathname === '/api/health/check'
      || /^\/api\/cameras\/[^/]+\/test$/.test(url.pathname))) return guardPost(req, res, url, user);
    const control = /^\/api\/cameras\/([^/]+)\/(ptz|light|preset|patrol|guard|pir)$/.exec(url.pathname);
    if (req.method === 'POST' && control) return cameraCommand(req, res, decodeURIComponent(control[1]), control[2], user);
    if (req.method !== 'GET') return send(res, 404, { error: 'not found' });

    if (url.pathname === '/api/cameras') {
      return cameraStates().then((states) => send(res, 200, {
        cameras: library.cameras().map((c) => cameraJson(c, states.get(c.id))),
      }));
    }
    const pir = /^\/api\/cameras\/([^/]+)\/pir$/.exec(url.pathname);
    if (pir) return readPir(res, decodeURIComponent(pir[1]));
    const controls = /^\/api\/cameras\/([^/]+)\/controls$/.exec(url.pathname);
    if (controls) return cameraControls(res, decodeURIComponent(controls[1]));
    const liveMp4 = /^\/api\/cameras\/([^/]+)\/live\.mp4$/.exec(url.pathname);
    if (liveMp4) return liveHttp(req, res, decodeURIComponent(liveMp4[1]), url.searchParams.get('stream'));
    const events = /^\/api\/cameras\/([^/]+)\/events$/.exec(url.pathname);
    if (events) {
      const id = decodeURIComponent(events[1]);
      const camera = library.camera(id);
      if (!camera) return send(res, 404, { error: `unknown camera ${id}` });
      const before = Number(url.searchParams.get('before')) || Infinity;
      const limit = Number(url.searchParams.get('limit')) || 50;
      return cameraStates().then((states) => send(res, 200, {
        camera: cameraJson(camera, states.get(id)),
        events: library.list(id, { before, limit }).map(eventJson),
      }));
    }
    if (url.pathname === '/api/guard') {
      if (!guard) return send(res, 404, { error: 'not found' });
      return send(res, 200, guard.state());
    }
    if (url.pathname === '/api/notifications') {
      if (!guard) return send(res, 404, { error: 'not found' });
      const after = Number(url.searchParams.get('after')) || 0;
      return send(res, 200, { last: guard.seq, notifications: guard.since(after).map(notificationJson) });
    }
    if (url.pathname === '/api/log') {
      return send(res, 200, { entries: log.list(Number(url.searchParams.get('limit')) || 200) });
    }
    return send(res, 404, { error: 'not found' });
  });

  // --- live view -------------------------------------------------------------
  // The bridge does not speak the cameras' protocol: neolink (a sibling
  // container) does, wakes a sleeping battery camera, and serves the stream as
  // fragmented MP4 over a websocket: one JSON text message
  // {"type":"init","mime":"video/mp4; codecs=...","codec","width","height"},
  // then the init segment, then fragments. The bridge relays it behind its own
  // login, in two forms:
  //   WS  /api/live?camera=<id>&stream=main|sub   as is, for the web page (MSE)
  //   GET /api/cameras/<id>/live.mp4?stream=...   the binary part only, as one
  //       progressive fMP4 HTTP response, for a native player (ExoPlayer, VLC)
  const liveSockets = new Set();
  const liveServer = new WebSocketServer({ noServer: true });
  const streamName = (q) => (q === 'sub' ? 'subStream' : 'mainStream');

  const liveProxy = (req, socket, head, url, user) => {
    const camera = url.searchParams.get('camera') || '';
    // The id must be a camera the bridge knows: it ends up in the upstream URL.
    if (!neolink || !library.camera(camera)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const stream = streamName(url.searchParams.get('stream'));
    liveServer.handleUpgrade(req, socket, head, (client) => {
      log.info('live', `${camera}/${stream} opened by ${user} (web)`);
      liveSockets.add(client);
      let upstream = null;
      let closed = false;
      const end = (code, reason) => {
        if (closed) return;
        closed = true;
        liveSockets.delete(client);
        if (upstream) upstream.terminate();
        // 4xxx codes are ours to define: the page shows the reason
        if (client.readyState === 1) client.close(code || 1000, (reason || '').slice(0, 120));
        else client.terminate();
      };
      client.on('close', () => {
        log.info('live', `${camera}/${stream} closed (web)`);
        end();
      });
      client.on('error', () => end());
      const relay = (data, isBinary) => {
        if (client.readyState === 1) client.send(data, { binary: isBinary });
      };
      neolink.openStream(camera, stream, relay).then((ws) => {
        if (closed) { ws.terminate(); return; }
        upstream = ws;
        // neolink closes with a reason ("stream not ready": the camera did not wake)
        ws.on('close', (code, reason) => end(4000, reason.toString() || 'stream ended'));
        ws.on('error', (err) => end(4001, err.message));
      }, (err) => {
        log.warn('live', `${camera}: ${err.message}`);
        end(4002, err.message);
      });
    });
  };

  // GET /api/cameras/<id>/pir: read on the camera now (waking it if needed)
  const readPir = (res, camera) => {
    if (!neolink) return send(res, 404, { error: 'the PIR switch needs neolink (NEOLINK_URL)' });
    if (!library.camera(camera)) return send(res, 404, { error: `unknown camera ${camera}` });
    return neolink.pir(camera).then(
      (value) => send(res, 200, pirRead(camera, value)),
      (err) => send(res, err.status === 404 ? 404 : 502, { error: err.message }),
    );
  };

  // --- camera controls (pan/tilt, presets, patrols, guard, light), via neolink ---
  const cameraControls = (res, camera) => {
    if (!neolink) return send(res, 404, { error: 'camera controls need neolink (NEOLINK_URL)' });
    if (!library.camera(camera)) return send(res, 404, { error: `unknown camera ${camera}` });
    return neolink.controls(camera).then((c) => {
      const { lightKind, ...shown } = c;
      send(res, 200, shown);
    }, (err) => send(res, 502, { error: err.message }));
  };

  // Checks a command body; returns the body for neolink, or an error message.
  const PTZ_COMMANDS = ['up', 'down', 'left', 'right', 'stop'];
  const commandBody = (kind, b) => {
    const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
    switch (kind) {
      case 'ptz':
        if (!PTZ_COMMANDS.includes(b.command)) return `command: ${PTZ_COMMANDS.join('|')}`;
        if (b.speed !== undefined && !int(b.speed, 1, 64)) return 'speed: 1-64';
        return { command: b.command, ...(b.speed !== undefined ? { speed: b.speed } : {}) };
      case 'light':
        return typeof b.on === 'boolean' ? { on: b.on } : 'on: true|false';
      case 'pir':
        return typeof b.enabled === 'boolean' ? { enabled: b.enabled } : 'enabled: true|false';
      case 'preset':
        if (!int(b.id, 0, 63)) return 'id: 0-63';
        if (b.save === true) {
          const name = typeof b.name === 'string' ? b.name.trim() : '';
          return name.length >= 1 && name.length <= 31 ? { id: b.id, name, save: true } : 'name: 1-31 characters';
        }
        return { id: b.id };
      case 'patrol':
        return int(b.id, 0, 63) && typeof b.run === 'boolean' ? { id: b.id, run: b.run } : 'id: 0-63 and run: true|false';
      case 'guard': {
        const out = {};
        if (b.action !== undefined) { if (!['set', 'go'].includes(b.action)) return 'action: set|go'; out.action = b.action; }
        if (b.enabled !== undefined) { if (typeof b.enabled !== 'boolean') return 'enabled: true|false'; out.enabled = b.enabled; }
        if (b.timeout !== undefined) { if (!int(b.timeout, 10, 300)) return 'timeout: 10-300 seconds'; out.timeout = b.timeout; }
        return Object.keys(out).length ? out : 'action (set|go), enabled and/or timeout';
      }
      default: return 'unknown command';
    }
  };

  // JSON only, and from this site only: a form on another site cannot send it
  // with the user's cookie. Answers the refusal itself and returns null.
  const refuseForeign = (req, res) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'send JSON' }) || true;
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      let host = null;
      try { host = new URL(origin).host; } catch (err) { /* bad origin: refused below */ }
      if (host !== req.headers.host) return send(res, 403, { error: 'cross-site request refused' }) || true;
    }
    return false;
  };
  const jsonBody = async (req, res) => {
    try {
      const body = JSON.parse((await readBody(req)) || '{}');
      return body && typeof body === 'object' ? body : {};
    } catch (err) {
      send(res, 400, { error: 'bad JSON' });
      return null;
    }
  };

  // --- the alarm app: level + profiles, health check on demand, test notification ---
  const guardPost = async (req, res, url, user) => {
    if (refuseForeign(req, res)) return undefined;
    if (!guard) return send(res, 404, { error: 'not found' });
    const body = await jsonBody(req, res);
    if (!body) return undefined;
    if (url.pathname === '/api/guard') {
      const error = guard.update(body);
      if (error) return send(res, 400, { error });
      return send(res, 200, guard.state());
    }
    if (url.pathname === '/api/health/check') {
      if (!neolink) return send(res, 404, { error: 'the health check needs neolink (NEOLINK_URL)' });
      const camera = typeof body.camera === 'string' ? body.camera : null;
      if (camera && !library.camera(camera)) return send(res, 404, { error: `unknown camera ${camera}` });
      log.info('guard', `health check asked by ${user}${camera ? ` for ${camera}` : ''}`);
      if (camera) guard.check(camera); else guard.checkAll();
      return send(res, 202, { ok: true });
    }
    let camera = '';
    try { camera = decodeURIComponent(url.pathname.split('/')[3]); } catch (err) { /* unknown below */ }
    const kind = body.kind === undefined ? 'motion' : body.kind;
    if (!['motion', 'battery', 'unreachable'].includes(kind)) return send(res, 400, { error: 'kind: motion|battery|unreachable' });
    const n = guard.test(camera, kind);
    if (!n) return send(res, 404, { error: `unknown camera ${camera}` });
    log.info('guard', `test notification (${kind}) for ${camera} sent by ${user}`);
    return send(res, 200, notificationJson(n));
  };

  const cameraCommand = async (req, res, camera, kind, user) => {
    if (refuseForeign(req, res)) return undefined;
    if (!neolink) return send(res, 404, { error: 'camera controls need neolink (NEOLINK_URL)' });
    if (!library.camera(camera)) return send(res, 404, { error: `unknown camera ${camera}` });
    const body = await jsonBody(req, res);
    if (!body) return undefined;
    const checked = commandBody(kind, body);
    if (typeof checked === 'string') return send(res, 400, { error: checked });
    if (kind === 'pir' && guard && !req.headers['user-agent']) {
      // The Homey app (Node, no User-Agent) still has its PIR flow cards, but the
      // PIR now follows the alarm app's profiles: its request is answered as done
      // so its flows go on, and the camera is left alone.
      log.info('control', `${camera}: PIR ${checked.enabled ? 'on' : 'off'} from Homey ignored (the alarm app's profile decides)`);
      return send(res, 200, { enabled: checked.enabled, readAt: Date.now(), ignored: true });
    }
    if (kind === 'pir') {
      try {
        const read = pirRead(camera, await neolink.setPir(camera, checked.enabled));
        log.info('control', `${camera}: PIR ${checked.enabled ? 'on' : 'off'} by ${user} -> camera reads ${read.enabled ? 'on' : 'off'}`);
        return send(res, 200, read);
      } catch (err) {
        log.warn('control', `${camera}: PIR ${checked.enabled ? 'on' : 'off'} by ${user} failed: ${err.message}`);
        return send(res, err.status === 404 ? 404 : 502, { error: err.message });
      }
    }
    try {
      const out = await neolink.command(camera, kind, checked);
      if (kind !== 'ptz') log.info('control', `${camera}: ${kind} ${JSON.stringify(checked)} by ${user} -> ${out.status}`);
      if (out.status >= 200 && out.status < 300) return send(res, 200, { ok: true });
      return send(res, out.status === 401 ? 502 : out.status, { error: (out.data && out.data.error) || `neolink HTTP ${out.status}` });
    } catch (err) {
      return send(res, 502, { error: err.message });
    }
  };

  // --- websocket: /api/cameras/<id>/talk (two-way talk, relayed to neolink) ---
  // Client -> bridge: one text message {"sampleRate": 48000}, then binary
  // 16-bit little-endian mono PCM at that rate, until it closes. The bridge
  // closes with 4000-4002 + a reason ("talk busy", "talk unsupported"...).
  const talkProxy = (req, socket, head, camera, user) => {
    if (!neolink || !library.camera(camera)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    liveServer.handleUpgrade(req, socket, head, (client) => {
      log.info('talk', `${camera} opened by ${user}`);
      liveSockets.add(client);
      let upstream = null;
      let closed = false;
      const waiting = []; // what the client sent before neolink answered
      const end = (code, reason) => {
        if (closed) return;
        closed = true;
        liveSockets.delete(client);
        if (upstream) { try { upstream.close(1000); } catch (err) { upstream.terminate(); } }
        if (client.readyState === 1) client.close(code || 1000, (reason || '').slice(0, 120));
        else client.terminate();
        log.info('talk', `${camera} closed`);
      };
      client.on('message', (data, isBinary) => {
        if (upstream && upstream.readyState === 1) upstream.send(data, { binary: isBinary });
        else if (!upstream && waiting.length < 200) waiting.push([data, isBinary]);
      });
      client.on('close', () => end());
      client.on('error', () => end());
      neolink.openTalk(camera).then((ws) => {
        if (closed) { ws.terminate(); return; }
        upstream = ws;
        for (const [data, isBinary] of waiting.splice(0)) ws.send(data, { binary: isBinary });
        ws.on('close', (code, reason) => end(4000, reason.toString() || 'talk ended'));
        ws.on('error', (err) => end(4001, err.message));
      }, (err) => {
        log.warn('talk', `${camera}: ${err.message}`);
        end(4002, err.message);
      });
    });
  };

  const liveHttp = (req, res, camera, quality) => {
    if (!neolink) return send(res, 404, { error: 'live view not configured (NEOLINK_URL)' });
    if (!library.camera(camera)) return send(res, 404, { error: `unknown camera ${camera}` });
    const stream = streamName(quality);
    log.info('live', `${camera}/${stream} opened (http)`);
    let upstream = null;
    let started = false;
    let done = false;
    const finish = (status, message) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (upstream) upstream.terminate();
      if (!started) send(res, status || 503, { error: message || 'la caméra ne répond pas' });
      else res.end();
      log.info('live', `${camera}/${stream} closed (http)`);
    };
    // A camera that does not wake in time: 503, before any byte of video.
    const timer = setTimeout(() => finish(503, 'la caméra ne s’est pas réveillée à temps'), liveWaitMs);
    // res, not req: a GET's request side closes as soon as it is read
    res.on('close', () => finish());
    let codec = null;
    let audio = false;
    const relay = (data, isBinary) => {
      if (done) return;
      if (!isBinary) {
        try { const meta = JSON.parse(data.toString()); codec = meta.codec || null; audio = Boolean(meta.audio); } catch (err) { /* not JSON: ignore */ }
        return;
      }
      if (!started) {
        started = true;
        clearTimeout(timer);
        // one small fragment per frame: nothing may hold them back (no proxy
        // buffering, no compression, no Nagle delay on the socket)
        if (res.socket) res.socket.setNoDelay(true);
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Cache-Control': 'no-store, no-transform',
          'X-Accel-Buffering': 'no',
          'X-Content-Type-Options': 'nosniff',
          'X-Audio': audio ? 'aac' : 'none',
          ...(codec ? { 'X-Video-Codec': codec } : {}),
        });
      }
      res.write(data);
    };
    neolink.openStream(camera, stream, relay).then((ws) => {
      if (done) { ws.terminate(); return; }
      upstream = ws;
      ws.on('close', (code, reason) => finish(503, reason.toString() || 'la caméra ne répond pas'));
      ws.on('error', (err) => finish(502, err.message));
    }, (err) => {
      log.warn('live', `${camera}: ${err.message}`);
      finish(502, err.message);
    });
    return undefined;
  };

  // --- websocket: /api/events ---
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://bridge');
    const talk = /^\/api\/cameras\/([^/]+)\/talk$/.exec(url.pathname);
    const user = url.pathname === '/api/events' || url.pathname === '/api/live' || talk ? authenticate(req) : null;
    if (user && url.pathname === '/api/live') {
      liveProxy(req, socket, head, url, user);
      return;
    }
    if (user && talk) {
      let camera = '';
      try { camera = decodeURIComponent(talk[1]); } catch (err) { /* bad escape: unknown camera */ }
      talkProxy(req, socket, head, camera, user);
      return;
    }
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.user = user;
      ws.alive = true;
      ws.on('pong', () => {
        ws.alive = true;
      });
      log.info('api', `event stream opened by ${user} (${req.socket.remoteAddress})`);
      ws.on('close', () => log.info('api', `event stream closed by ${user}`));
      ws.send(JSON.stringify({
        type: 'hello', version, cameras: library.cameras().map((c) => cameraJson(c)),
        // the alarm app sends its level and profiles back on each connection (POST /api/guard),
        // and reads what it missed with GET /api/notifications?after=<its last seq>
        ...(guard ? { level: guard.level, lastNotification: guard.seq } : {}),
      }));
    });
  });

  const broadcast = (message) => {
    const json = JSON.stringify(message);
    for (const ws of wss.clients) if (ws.readyState === 1) ws.send(json);
  };
  const onEvent = ({ phase, event, isNew }) => {
    log.info(`Camera ${event.camera}`, `${phase} ${event.id}`);
    broadcast({ type: 'event', phase, camera: event.camera, event: eventJson(event) });
    if (guard) guard.onEvent(phase, event, isNew !== false);
    // a camera that just sent a photo is awake: a free chance to refresh its PIR state
    if (neolink && phase === 'photo') {
      neolink.pir(event.camera, { wake: false }).then((value) => pirRead(event.camera, value), () => { /* asleep again: keep the last one */ });
    }
  };
  library.on('event', onEvent);
  const onNotification = (n) => broadcast({ type: 'notification', notification: notificationJson(n) });
  const onGuardPir = (camera, value) => pirRead(camera, value);
  // level or profiles changed (from the app or the web page): every screen shows the new matrix
  const onGuardChanged = () => broadcast({ type: 'guard', guard: guard.state() });
  if (guard) { guard.on('notification', onNotification); guard.on('pir', onGuardPir); guard.on('changed', onGuardChanged); }

  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
  }, PING_MS);
  pinger.unref();

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      const actual = server.address().port;
      log.info('api', `API listening on ${actual}`);
      resolve({
        port: actual,
        close: () => new Promise((r) => {
          clearInterval(pinger);
          library.off('event', onEvent);
          if (guard) { guard.off('notification', onNotification); guard.off('pir', onGuardPir); guard.off('changed', onGuardChanged); }
          for (const ws of wss.clients) ws.terminate();
          for (const ws of liveSockets) ws.terminate();
          wss.close();
          server.closeAllConnections();
          server.close(() => r());
        }),
      });
    });
  });
}

module.exports = { startApi, mediaUrl };
