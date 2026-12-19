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

function startApi({ port, htpasswd, library, version, rtspTemplate, neolinkUrl }) {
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
  const cameraJson = (c) => ({
    id: c.id,
    events: c.events,
    latest: c.latest ? eventJson(c.latest) : null,
    rtsp: rtspTemplate ? rtspTemplate.replace(/\{camera\}/g, encodeURIComponent(c.id)) : null,
    live: Boolean(neolinkUrl),
  });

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
    if (req.method !== 'GET') return send(res, 404, { error: 'not found' });

    if (url.pathname === '/api/cameras') return send(res, 200, { cameras: library.cameras().map(cameraJson) });
    const events = /^\/api\/cameras\/([^/]+)\/events$/.exec(url.pathname);
    if (events) {
      const id = decodeURIComponent(events[1]);
      const camera = library.camera(id);
      if (!camera) return send(res, 404, { error: `unknown camera ${id}` });
      const before = Number(url.searchParams.get('before')) || Infinity;
      const limit = Number(url.searchParams.get('limit')) || 50;
      return send(res, 200, { camera: cameraJson(camera), events: library.list(id, { before, limit }).map(eventJson) });
    }
    if (url.pathname === '/api/log') {
      return send(res, 200, { entries: log.list(Number(url.searchParams.get('limit')) || 200) });
    }
    return send(res, 404, { error: 'not found' });
  });

  // --- websocket: /api/live?camera=<id>&stream=main|sub ---
  // The live view for the web page. The bridge does not touch the camera:
  // neolink (a sibling container) speaks the camera's protocol and serves the
  // stream as fragmented MP4 over a websocket (a JSON "meta" message, then the
  // binary fragments), which a browser plays with Media Source Extensions.
  // This only puts the bridge's login in front of it, so neolink's own port
  // never has to be reachable from outside.
  const liveSockets = new Set();
  const liveServer = new WebSocketServer({ noServer: true });
  const liveProxy = (req, socket, head, url, user) => {
    const camera = url.searchParams.get('camera') || '';
    const stream = url.searchParams.get('stream') === 'sub' ? 'subStream' : 'mainStream';
    // The id must be a camera the bridge knows: it ends up in the upstream URL.
    if (!neolinkUrl || !library.camera(camera)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    liveServer.handleUpgrade(req, socket, head, (client) => {
      const target = `${neolinkUrl.replace(/^http/i, 'ws')}/api/stream?path=${encodeURIComponent(`/${camera}/${stream}`)}`;
      log.info('api', `live view of ${camera}/${stream} opened by ${user}`);
      const upstream = new WebSocket(target, { handshakeTimeout: 10000 });
      liveSockets.add(client);
      const end = () => {
        liveSockets.delete(client);
        client.terminate();
        upstream.terminate();
      };
      upstream.on('message', (data, isBinary) => {
        if (client.readyState === 1) client.send(data, { binary: isBinary });
      });
      upstream.on('error', (err) => {
        log.warn('api', `live view of ${camera}: ${err.message}`);
        end();
      });
      upstream.on('close', end);
      client.on('close', () => {
        log.info('api', `live view of ${camera} closed`);
        end();
      });
      client.on('error', end);
    });
  };

  // --- websocket: /api/events ---
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://bridge');
    const user = url.pathname === '/api/events' || url.pathname === '/api/live' ? authenticate(req) : null;
    if (user && url.pathname === '/api/live') {
      liveProxy(req, socket, head, url, user);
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
      ws.send(JSON.stringify({ type: 'hello', version, cameras: library.cameras().map(cameraJson) }));
    });
  });

  const broadcast = (message) => {
    const json = JSON.stringify(message);
    for (const ws of wss.clients) if (ws.readyState === 1) ws.send(json);
  };
  const onEvent = ({ phase, event }) => {
    log.info(`Camera ${event.camera}`, `${phase} ${event.id}`);
    broadcast({ type: 'event', phase, camera: event.camera, event: eventJson(event) });
  };
  library.on('event', onEvent);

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
