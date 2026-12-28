'use strict';

// One FulliClient shared by the badge(s), same shape as lib/somfy-account.js:
// the credentials live in the app settings (Fulli tab), entered once, so pairing
// is a plain picker over the badges of the account.

const { FulliClient } = require('./fulli-client');

let client = null;
let signature = null;

// Returns null when nothing is configured yet. A client whose password was
// refused stays refused until the credentials change or `retry` is asked for:
// the daily poll must not lock the account by insisting.
function getClient(homey, { retry = false } = {}) {
  const username = homey.settings.get('fulli_username');
  const password = homey.settings.get('fulli_password');
  if (!username || !password) return null;

  const sig = JSON.stringify([username, password]);
  if (!client || sig !== signature || (retry && client.refused)) {
    client = new FulliClient({ username, password });
    signature = sig;
  }
  return client;
}

// The message shown to the user; the raw one goes to the log.
function describe(homey, err) {
  const text = err.code && homey.__(`fulli.errors.${err.code}`);
  return text || err.message;
}

module.exports = { getClient, describe };
