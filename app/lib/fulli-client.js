'use strict';

// Client for the Fulli toll-badge customer area (France). There is no public API:
// this plays the website's own forms, both of them plain HTML — the sign-in
// (Keycloak on sso.aprr.fr: customer number, then password) and the page that
// holds the licence plate of each badge. See docs/fingerprints.md.

const http = require('http');
const https = require('https');

const SITE = 'https://www.fulli.com';
const SSO = 'https://sso.aprr.fr';
const PLATE_PATH = '/customer-space/registration-plate';
const TIMEOUT = 20000;
const MAX_REDIRECTS = 12;

class FulliError extends Error {

  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }

}

const normalizePlate = (plate) => String(plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

const ENTITIES = { amp: '&', quot: '"', lt: '<', gt: '>', apos: "'" };
const decode = (text) => text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
  if (entity[0] !== '#') return ENTITIES[entity.toLowerCase()] || match;
  return String.fromCodePoint(/^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10));
});

function attributes(tag) {
  const result = {};
  const pattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const [, name, a, b, c] of tag.replace(/^<\w+/, '').matchAll(pattern)) {
    result[name.toLowerCase()] = decode(a ?? b ?? c ?? '');
  }
  return result;
}

// Returns the forms of a page with the values a browser would submit.
function parseForms(html) {
  return [...html.matchAll(/(<form\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)<\/form>/gi)].map(([, tag, body]) => {
    const fields = {};
    for (const [input] of body.matchAll(/<input\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)) {
      const { name, type = 'text', value = '', ...rest } = attributes(input);
      if (!name || ['button', 'image', 'reset', 'file'].includes(type)) continue;
      if (['checkbox', 'radio'].includes(type) && !('checked' in rest)) continue;
      fields[name] = value;
    }
    for (const [, select, options] of body.matchAll(/(<select\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)<\/select>/gi)) {
      const values = [...options.matchAll(/<option\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi)].map(([option]) => attributes(option));
      const selected = values.find((option) => 'selected' in option) || values[0];
      const { name } = attributes(select);
      if (name && selected) fields[name] = selected.value || '';
    }
    return { ...attributes(tag), fields };
  });
}

class FulliClient {

  constructor({ username, password, site = SITE, sso = SSO }) {
    this.username = username;
    this.password = password;
    this.site = site;
    this.sso = sso;
    this.cookies = new Map();
    this.queue = Promise.resolve();
  }

  // One request sequence at a time: the site ties every form to the session, and
  // two parallel sign-ins would throw away each other's cookies.
  run(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  getBadges() {
    return this.run(() => this.fetchBadges());
  }

  getBadge(number) {
    return this.run(() => this.fetchBadge(number));
  }

  setPlate(number, plate) {
    return this.run(() => this.changePlate(number, plate));
  }

  async fetchBadges() {
    let page = await this.request(this.site + PLATE_PATH);
    let badges = this.parseBadges(page);
    if (!badges.length) {
      await this.login();
      page = await this.request(this.site + PLATE_PATH);
      badges = this.parseBadges(page);
    }
    if (!badges.length) throw new FulliError('NO_BADGE', new URL(page.url).pathname);
    return badges;
  }

  async fetchBadge(number) {
    const badge = (await this.fetchBadges()).find((item) => item.number === number);
    if (!badge) throw new FulliError('NO_BADGE');
    return badge;
  }

  // Changes the plate, then reads the page again: only what Fulli shows counts.
  async changePlate(number, plate) {
    const badge = await this.fetchBadge(number);
    if (badge.plate === plate) return badge;
    await this.request(badge.action, { ...badge.fields, 'plate_element[registration]': plate });
    const updated = await this.fetchBadge(number);
    if (updated.plate !== plate) throw new FulliError('NOT_SAVED');
    return updated;
  }

  parseBadges({ html, url }) {
    return parseForms(html)
      .filter(({ fields }) => fields.hidden_product_number && 'plate_element[registration]' in fields)
      .map(({ action, fields }) => ({
        number: fields.hidden_product_number,
        plate: normalizePlate(fields['plate_element[registration]']),
        action: new URL(action || url, url).href,
        fields,
      }));
  }

  // Signs in like the website: customer number first, then password.
  async login() {
    // A refused password is not tried again, so the account cannot get locked.
    if (this.refused) throw new FulliError('BAD_CREDENTIALS');
    this.cookies.clear();
    let page = await this.request(`${this.site}/customer/login`);
    page = await this.submitLogin(page, 'identifier', this.username);
    page = await this.submitLogin(page, 'password', this.password);
    if (new URL(page.url).origin === this.sso) {
      if (parseForms(page.html).some(({ fields }) => 'password' in fields)) {
        this.refused = true;
        throw new FulliError('BAD_CREDENTIALS');
      }
      throw new FulliError('LOGIN_STEP', new URL(page.url).pathname);
    }
  }

  async submitLogin(page, field, value) {
    // The bot check is never worked around: signing in then has to be done by hand.
    if (/class="[^"]*frc-captcha|data-sitekey=/i.test(page.html)) throw new FulliError('CAPTCHA');
    const form = parseForms(page.html).find(({ fields }) => field in fields);
    if (!form) throw new FulliError(field === 'password' ? 'BAD_CREDENTIALS' : 'LOGIN_STEP', field);
    const action = new URL(form.action, page.url);
    if (action.origin !== this.sso) throw new FulliError('LOGIN_STEP', action.origin);
    return this.request(action.href, { ...form.fields, [field]: value });
  }

  async request(target, form) {
    let url = new URL(target);
    let body = form && new URLSearchParams(form).toString();
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      // Cookies and passwords only ever go to Fulli and its sign-in server.
      if (![this.site, this.sso].includes(url.origin)) throw new FulliError('UNEXPECTED_HOST', url.origin);
      const response = await this.send(url, body);
      if (response.status >= 300 && response.status < 400 && response.location) {
        url = new URL(response.location, url);
        body = undefined;
        continue;
      }
      if (response.status >= 400) throw new FulliError('HTTP', `${response.status} ${url.pathname}`);
      return { url: url.href, html: response.html };
    }
    throw new FulliError('HTTP', 'too many redirects');
  }

  send(url, body) {
    return new Promise((resolve, reject) => {
      const jar = this.cookies.get(url.origin) || new Map();
      this.cookies.set(url.origin, jar);
      const headers = {
        'User-Agent': 'Mozilla/5.0 (compatible; Homey)',
        Accept: 'text/html',
        'Accept-Language': 'fr',
      };
      if (jar.size) headers.Cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
      if (body !== undefined) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        headers['Content-Length'] = Buffer.byteLength(body);
      }
      const request = (url.protocol === 'http:' ? http : https).request(url, {
        method: body === undefined ? 'GET' : 'POST', headers,
      }, (response) => {
        for (const cookie of response.headers['set-cookie'] || []) {
          const [pair, ...options] = cookie.split(';');
          const index = pair.indexOf('=');
          const name = pair.slice(0, index).trim();
          const expired = options.some((option) => {
            const [key, value = ''] = option.trim().split('=');
            if (/^max-age$/i.test(key)) return Number(value) <= 0;
            return /^expires$/i.test(key) && Date.parse(value) < Date.now();
          });
          if (expired) jar.delete(name);
          else jar.set(name, pair.slice(index + 1).trim());
        }
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          clearTimeout(timer);
          resolve({
            status: response.statusCode,
            location: response.headers.location,
            html: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      const timer = setTimeout(() => request.destroy(new FulliError('TIMEOUT')), TIMEOUT);
      request.on('error', (err) => {
        clearTimeout(timer);
        reject(err.code && !(err instanceof FulliError) ? new FulliError('NETWORK', err.code) : err);
      });
      request.end(body);
    });
  }

}

module.exports = { FulliClient, FulliError, normalizePlate, parseForms };
