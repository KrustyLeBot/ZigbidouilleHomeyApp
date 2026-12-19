'use strict';

// The connection to reolink-bridge (bridge/reolink in this repo), shared by
// every camera device: one websocket for the "motion" events, plain HTTP for
// pairing and for fetching the photos. Same shape as lib/petlibro-bridge.js:
// the address and login live in the APP settings (Settings -> Reolink), one
// socket serves every device, and a device subscribes by camera id (the
// camera's folder name on the bridge).
//
// The bridge only reads the folder the cameras upload to by FTP. There is no
// connection to a camera from here, so a battery camera is never woken by
// this app: it sends a photo and a clip by itself when its PIR fires.

const http = require('http');
const https = require('https');
const WebSocket = require('ws');
const errlog = require('./errlog');

// Every network step gets a deadline — a hung request otherwise produces no
// log line at all, indistinguishable from code that never ran (CLAUDE.md).
const REQUEST_TIMEOUT = 10000;
const RECONNECT_MIN = 5000;
const RECONNECT_MAX = 60000;
// The bridge pings every 30 s; silence well past that means a dead socket TCP
// has not noticed yet.
const IDLE_CLOSE = 90000;

const subscribers = new Map(); // camera id -> Set<handler>
const known = new Map(); // camera id -> last camera snapshot received

let homeyRef = null;
let socket = null;
let connected = false;
let reconnectTimer = null;
let idleTimer = null;
let attempts = 0;
let stopped = false;

function config(homey) {
  const raw = (homey.settings.get('reolink_url') || '').trim().replace(/\/+$/, '');
  const username = homey.settings.get('reolink_username') || '';
  const password = homey.settings.get('reolink_password') || '';
  if (!raw || !username || !password) return null;
  const url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  return { url, username, password };
}

function authHeader(cfg) {
  return `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64')}`;
}

// JSON GET on the bridge. Rejects with the bridge's own error message when it
// gives one, so the settings page and the pairing screen show something a
// human can act on.
function request(homey, path) {
  const cfg = config(homey);
  if (!cfg) return Promise.reject(new Error(homey.__('reolink.not_configured')));
  const url = new URL(path, `${cfg.url}/`);
  const lib = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = lib.request(url, {
      method: 'GET',
      headers: { Authorization: authHeader(cfg), Accept: 'application/json' },
      timeout: REQUEST_TIMEOUT,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let data = null;
        try {
          data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch (err) {
          // not JSON: handled by the status check below
        }
        if (res.statusCode === 401) return reject(new Error(homey.__('reolink.bad_login')));
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error((data && data.error) || `HTTP ${res.statusCode}`));
        }
        return resolve(data);
      });
    });
    req.on('timeout', () => req.destroy(new Error(`no answer from the bridge within ${REQUEST_TIMEOUT / 1000} s`)));
    req.on('error', reject);
    req.end();
  });
}

// A bridge (or live stream) address with the bridge login embedded, for the
// players Homey runs itself: they cannot send an Authorization header. The
// RTSP live stream (neolink, in the bridge's compose) uses the same login.
function authUrl(homey, target) {
  const cfg = config(homey);
  if (!cfg) throw new Error(homey.__('reolink.not_configured'));
  const url = new URL(target, `${cfg.url}/`);
  url.username = cfg.username;
  url.password = cfg.password;
  return url.toString();
}

// Streams a bridge file (a photo, given as the "/media/..." path of an event)
// into `stream`. Used by Homey images, which pull their bytes lazily and so
// need the login on every fetch.
function download(homey, path, stream) {
  const cfg = config(homey);
  if (!cfg) return Promise.reject(new Error(homey.__('reolink.not_configured')));
  const url = new URL(path, `${cfg.url}/`);
  const lib = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = lib.get(url, { headers: { Authorization: authHeader(cfg) }, timeout: REQUEST_TIMEOUT }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(res.statusCode === 401 ? homey.__('reolink.bad_login') : `HTTP ${res.statusCode}`));
      }
      res.pipe(stream);
      res.on('end', resolve);
      res.on('error', reject);
      return undefined;
    });
    req.on('timeout', () => req.destroy(new Error(`no answer from the bridge within ${REQUEST_TIMEOUT / 1000} s`)));
    req.on('error', reject);
  });
}

// --- live stream -------------------------------------------------------------

function subscribe(homey, cameraId, handler) {
  homeyRef = homey;
  if (!subscribers.has(cameraId)) subscribers.set(cameraId, new Set());
  subscribers.get(cameraId).add(handler);
  stopped = false;
  if (!socket) connect();
  // Replay what is already known, so a device created while the socket is up
  // does not wait for the next event to learn its stream address.
  if (known.has(cameraId)) {
    try {
      handler({ type: 'camera', camera: known.get(cameraId) });
    } catch (err) {
      errlog.add('Reolink: handler failed', err);
    }
  }
}

function unsubscribe(cameraId, handler) {
  const set = subscribers.get(cameraId);
  if (set) {
    set.delete(handler);
    if (!set.size) subscribers.delete(cameraId);
  }
  if (!subscribers.size) close();
}

function dispatch(cameraId, message) {
  const set = subscribers.get(cameraId);
  if (!set) return;
  for (const handler of set) {
    try {
      handler(message);
    } catch (err) {
      errlog.add('Reolink: handler failed', err);
    }
  }
}

function dispatchAll(message) {
  for (const cameraId of subscribers.keys()) dispatch(cameraId, message);
}

function armIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (socket) socket.terminate();
  }, IDLE_CLOSE);
}

function scheduleReconnect() {
  if (stopped || reconnectTimer || !subscribers.size) return;
  const delay = Math.min(RECONNECT_MIN * 2 ** attempts, RECONNECT_MAX);
  attempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function connect() {
  if (stopped || socket || !homeyRef) return;
  const cfg = config(homeyRef);
  if (!cfg) return; // not configured: a later subscribe() or settings save retries

  const wsUrl = `${cfg.url.replace(/^http/i, 'ws')}/api/events`;
  const ws = new WebSocket(wsUrl, { headers: { Authorization: authHeader(cfg) }, handshakeTimeout: REQUEST_TIMEOUT });
  socket = ws;

  ws.on('open', () => {
    attempts = 0;
    armIdle();
    if (!connected) {
      connected = true;
      errlog.info('Reolink bridge', `event stream connected (${wsUrl})`);
      dispatchAll({ type: 'bridge', connected: true });
    }
  });

  ws.on('ping', armIdle);

  ws.on('message', (raw) => {
    armIdle();
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch (err) {
      return;
    }
    if (message.type === 'hello') {
      for (const camera of message.cameras || []) {
        known.set(camera.id, camera);
        dispatch(camera.id, { type: 'camera', camera });
      }
    } else if (message.type === 'event' && message.camera) {
      dispatch(message.camera, message);
    }
  });

  ws.on('unexpected-response', (req, res) => {
    errlog.add('Reolink bridge', new Error(res.statusCode === 401
      ? 'event stream refused: wrong username or password (Settings -> Reolink)'
      : `event stream refused: HTTP ${res.statusCode}`));
  });

  ws.on('error', (err) => {
    // Logged once per outage, not once per retry: a NAS that is off for an
    // hour would otherwise fill the log with the same line.
    if (connected || attempts <= 1) errlog.add('Reolink bridge: event stream', err);
  });

  ws.on('close', () => {
    // A socket replaced by reconnect() closes late: it must not clear the new one.
    if (socket !== ws) return;
    if (idleTimer) clearTimeout(idleTimer);
    socket = null;
    if (connected) {
      connected = false;
      errlog.info('Reolink bridge', 'event stream disconnected, reconnecting');
      dispatchAll({ type: 'bridge', connected: false });
    }
    scheduleReconnect();
  });
}

function close() {
  stopped = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (idleTimer) clearTimeout(idleTimer);
  reconnectTimer = null;
  if (socket) socket.terminate();
  socket = null;
  connected = false;
}

// Settings changed: drop the socket and come back with the new credentials.
function reconnect() {
  if (socket) socket.terminate();
  socket = null;
  connected = false;
  attempts = 0;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  stopped = false;
  if (subscribers.size) connect();
}

module.exports = {
  request,
  download,
  authUrl,
  subscribe,
  unsubscribe,
  reconnect,
  isConnected: () => connected,
  isConfigured: (homey) => Boolean(config(homey)),
};
