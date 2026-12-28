'use strict';

const assert = require('node:assert');
const http = require('node:http');
const { test, beforeEach, afterEach } = require('node:test');
const { FulliClient } = require('../lib/fulli-client');

// Minimal copy of the two servers: Drupal site and Keycloak sign-in.
const BADGE = '0000000000000000001';
let site; let sso; let state;

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => handler(req, res, new URLSearchParams(body)));
  }).listen(0, '127.0.0.1', () => resolve(server));
});
const origin = (server) => `http://127.0.0.1:${server.address().port}`;
const redirect = (res, location, cookies = []) => res.writeHead(302, { location, 'set-cookie': cookies }).end();

beforeEach(async () => {
  state = { plate: 'AA123BB', logins: 0, passwords: 0, session: 's1', save: true, captcha: false };
  sso = await listen((req, res, body) => {
    const url = new URL(req.url, 'http://x');
    const step = url.searchParams.get('step');
    const widget = state.captcha ? '<div class="frc-captcha" data-sitekey="x"></div>' : '';
    const form = (name, next) => res.end(`<form id="f" action="/auth?step=${next}&amp;tab_id=a%2Bb" method="post">
      <input name="${name}" type="text" value=""/>${widget}<button type="submit">Next</button></form>`);
    if (!step) { res.setHeader('set-cookie', 'AUTH=1; Path=/; HttpOnly'); return form('identifier', 'id'); }
    assert.match(req.headers.cookie, /AUTH=1/);
    assert.equal(url.searchParams.get('tab_id'), 'a+b');
    if (step === 'id') return body.get('identifier') === 'user' ? form('password', 'pw') : form('identifier', 'id');
    state.passwords++;
    if (body.get('password') !== 'pa&ss é') return form('password', 'pw');
    return redirect(res, `${origin(site)}/openid-connect/keycloak?code=c`);
  });
  site = await listen((req, res, body) => {
    const { pathname } = new URL(req.url, 'http://x');
    const signedIn = (req.headers.cookie || '').includes(`SESS=${state.session}`);
    if (pathname === '/customer/login') return redirect(res, `${origin(sso)}/auth`);
    if (pathname === '/openid-connect/keycloak') { state.logins++; return redirect(res, '/', [`SESS=${state.session}; HttpOnly`]); }
    if (pathname !== '/customer-space/registration-plate') return res.end('<h1>Accueil</h1>');
    if (!signedIn) return redirect(res, '/');
    if (req.method === 'POST') {
      assert.deepEqual([...body.keys()].sort(), ['form_build_id', 'form_id', 'form_token', 'hidden_product_number', 'op',
        'plate_element[registration]', 'plate_element[registration_country]']);
      assert.equal(body.get('op'), 'Mettre à jour');
      assert.equal(body.get('plate_element[registration_country]'), '250');
      if (state.save) state.plate = body.get('plate_element[registration]');
      return redirect(res, pathname);
    }
    return res.end(`<form class="update-registration-form" action="${pathname}" method="post" novalidate>
      <input type="hidden" name="hidden_product_number" value="${BADGE}" />
      <input type="text" name="plate_element[registration]" pattern="^[A-Z](?:[ -](?=[A-Z])){3,13}$" value="${state.plate}" />
      <select name="plate_element[registration_country]"><option value="756">SUISSE</option><option value="250" selected="selected">FRANCE</option></select>
      <input type="submit" name="op" value="Mettre &agrave; jour" />
      <input type="hidden" name="form_build_id" value="b" /><input type="hidden" name="form_token" value="t" />
      <input type="hidden" name="form_id" value="update_registration_form_1" /></form>`.replace('&agrave;', '&#xE0;'));
  });
});
afterEach(() => { site.close(); sso.close(); });

const client = (options) => new FulliClient({
  username: 'user', password: 'pa&ss é', site: origin(site), sso: origin(sso), ...options,
});

test('signs in, switches the plate and reuses the session', async () => {
  const fulli = client();
  assert.equal((await fulli.getBadges())[0].plate, 'AA123BB');
  assert.equal((await fulli.setPlate(BADGE, '123ABC45')).plate, '123ABC45');
  assert.equal(state.plate, '123ABC45');
  assert.equal(state.logins, 1);
});

test('signs in again once the session has expired', async () => {
  const fulli = client();
  await fulli.getBadges();
  state.session = 's2';
  await fulli.setPlate(BADGE, 'CC333DD');
  assert.equal(state.plate, 'CC333DD');
  assert.equal(state.logins, 2);
});

test('sends a refused password only once', async () => {
  const fulli = client({ password: 'wrong' });
  await assert.rejects(fulli.getBadges(), { code: 'BAD_CREDENTIALS' });
  await assert.rejects(fulli.getBadges(), { code: 'BAD_CREDENTIALS' });
  assert.equal(state.passwords, 1);
});

test('reports a plate Fulli did not save', async () => {
  state.save = false;
  await assert.rejects(client().setPlate(BADGE, 'CC333DD'), { code: 'NOT_SAVED' });
});

test('stops at a bot check', async () => {
  state.captcha = true;
  await assert.rejects(client().getBadges(), { code: 'CAPTCHA' });
  assert.equal(state.passwords, 0);
});

test('never follows a redirect to another host', async () => {
  await assert.rejects(client({ sso: 'http://127.0.0.1:1' }).getBadges(), { code: 'UNEXPECTED_HOST' });
});
