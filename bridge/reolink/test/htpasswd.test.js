'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bcrypt = require('bcryptjs');
const { Htpasswd } = require('../src/htpasswd');

test('the main login from the environment, plus optional htpasswd users', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlb-auth-'));
  const file = path.join(dir, 'htpasswd');
  const onlyMain = new Htpasswd(file, { user: 'user', password: 'secret' });
  assert.equal(onlyMain.hasUsers(), true); // no file needed
  assert.equal(onlyMain.verify('user', 'secret'), true);
  assert.equal(onlyMain.verify('user', 'wrong'), false);
  assert.equal(onlyMain.checkHeader(`Basic ${Buffer.from('user:secret').toString('base64')}`), 'user');

  fs.writeFileSync(file, `other:${bcrypt.hashSync('pw2', 4)}\n`);
  const both = new Htpasswd(file, { user: 'user', password: 'secret' });
  assert.equal(both.verify('other', 'pw2'), true);
  assert.equal(both.verify('user', 'secret'), true);
  assert.equal(new Htpasswd(file).verify('user', 'secret'), false);
});
