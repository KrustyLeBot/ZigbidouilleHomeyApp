'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const {
  parseAlarm, kindLabel, typeLabel, alarmText, deviceName,
} = require('../lib/somfy-alarm-events');

test('an intrusion gives the sensor and when it ends', () => {
  const event = parseAlarm({
    key: 'alarm.trespass', device_id: 'd1', device_type: 'pir', end_at: '2022-03-14T17:20:42.000000Z',
  });
  assert.deepStrictEqual(event, {
    type: 'alarm', triggered: true, kind: 'intrusion', deviceIds: ['d1'], deviceType: 'pir', endsAt: 1647278442000,
  });
  assert.strictEqual(typeLabel(event.deviceType, 'fr'), 'Détecteur de mouvement');
});

test('smoke has a list of devices and no usable end', () => {
  const event = parseAlarm({ key: 'alarm.domestic.fire', devices: ['d2'], end_at: 'None' });
  assert.deepStrictEqual(event, {
    type: 'alarm', triggered: true, kind: 'fire', deviceIds: ['d2'], deviceType: 'smoke', endsAt: null,
  });
  assert.strictEqual(kindLabel(event.kind, 'fr'), 'Fumée');
});

test('an SOS names no device', () => {
  assert.deepStrictEqual(parseAlarm({ key: 'alarm.panic', device_id: null, device_type: null }).deviceIds, []);
});

test('an end only stops its own kinds', () => {
  assert.deepStrictEqual(parseAlarm({ key: 'alarm.end' }).kinds, ['intrusion', 'sos']);
  assert.deepStrictEqual(parseAlarm({ key: 'alarm.domestic.fire.end' }).kinds, ['fire']);
});

test('state changes and the rest are not alarms', () => {
  assert.strictEqual(parseAlarm({ key: 'security.level.change' }), null);
  assert.strictEqual(parseAlarm({}), null);
});

test('the text tag is a complete sentence', () => {
  const sensor = deviceName({ label: 'Salon', device_definition: { label: 'Myfox Security Infrared Sensor' } }, 'fr');
  const common = { language: 'fr', timezone: 'Europe/Paris', at: Date.parse('2026-12-28T13:32:00Z') };
  assert.strictEqual(alarmText({ kind: 'intrusion', sensor, ...common }), 'Intrusion détectée : Salon (détecteur de mouvement), à 14:32');
  assert.strictEqual(alarmText({ kind: 'sos', sensor: '', ...common }), 'SOS déclenché, à 14:32');
});
