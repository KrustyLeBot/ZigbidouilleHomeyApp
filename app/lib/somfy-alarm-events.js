'use strict';

// Pure reading of Somfy's `alarm.*` websocket messages: what went off, which
// sensors, until when. Kept free of Homey and `ws` so it runs under node:test.
// Payload shapes come from Minims/SomfyProtect2MQTT — see docs/fingerprints.md.

// Homey flow tags are plain text, so the words are picked here.
const KIND_LABELS = {
  intrusion: { en: 'Intrusion', fr: 'Intrusion' },
  sos: { en: 'SOS', fr: 'SOS' },
  fire: { en: 'Smoke', fr: 'Fumée' },
  domestic: { en: 'Domestic alert', fr: 'Alerte domestique' },
  unknown: { en: 'Alarm', fr: 'Alarme' },
};

const TYPE_LABELS = [
  [/smoke/, { en: 'Smoke detector', fr: 'Détecteur de fumée' }],
  [/pir|infrared|motion/, { en: 'Motion detector', fr: 'Détecteur de mouvement' }],
  [/tag/, { en: 'Door/window sensor', fr: "Détecteur d'ouverture" }],
  [/camera|somfy one/, { en: 'Camera', fr: 'Caméra' }],
  [/siren/, { en: 'Siren', fr: 'Sirène' }],
  [/fob/, { en: 'Key fob', fr: 'Badge' }],
];

// The opening of the ready-made sentence (the card's Text tag).
const SENTENCES = {
  intrusion: { en: 'Intrusion detected', fr: 'Intrusion détectée' },
  sos: { en: 'SOS triggered', fr: 'SOS déclenché' },
  fire: { en: 'Smoke detected', fr: 'Fumée détectée' },
  domestic: { en: 'Domestic alert', fr: 'Alerte domestique' },
  unknown: { en: 'Alarm triggered', fr: 'Alarme déclenchée' },
};

const pick = (labels, language) => labels[language] || labels.en;

const kindLabel = (kind, language) => pick(KIND_LABELS[kind] || KIND_LABELS.unknown, language);

function typeLabel(raw, language) {
  const type = String(raw || '').toLowerCase();
  const found = TYPE_LABELS.find(([pattern]) => pattern.test(type));
  return found ? pick(found[1], language) : '';
}

// "Intrusion détectée : Salon (détecteur de mouvement), à 14:32" — meant to be
// dropped as is into a push notification.
function alarmText({ kind, sensor, language, timezone, at = Date.now() }) {
  const fr = language === 'fr';
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: timezone }).format(at);
  const what = pick(SENTENCES[kind] || SENTENCES.unknown, language);
  return `${what}${sensor ? `${fr ? ' : ' : ': '}${sensor}` : ''}, ${fr ? 'à' : 'at'} ${time}`;
}

// "Salon (détecteur de mouvement)" from a device of GET /v3/site/{id}/device.
function deviceName(device, language) {
  const definition = device.device_definition || {};
  const type = typeLabel(definition.label || definition.type, language);
  if (!device.label) return type;
  return type && type.toLowerCase() !== device.label.toLowerCase() ? `${device.label} (${type.toLowerCase()})` : device.label;
}

// null for anything that is not an alarm starting or ending. An end names the
// kinds it stops: `alarm.end` says nothing about a smoke alert.
function parseAlarm(message) {
  const key = String((message && message.key) || '');
  if (key === 'alarm.end') return { type: 'alarm', triggered: false, kinds: ['intrusion', 'sos'] };

  let kind;
  if (key === 'alarm.trespass') kind = 'intrusion';
  else if (key === 'alarm.panic') kind = 'sos';
  else if (key.startsWith('alarm.domestic.fire')) kind = 'fire';
  else if (key.startsWith('alarm.domestic.')) kind = 'domestic';
  else return null;

  if (key.endsWith('.end')) return { type: 'alarm', triggered: false, kinds: [kind] };

  // Intrusions carry `device_id`, smoke a `devices` list; `end_at` can be the
  // string "None", which Date.parse turns into NaN.
  const ids = Array.isArray(message.devices) ? message.devices : [message.device_id];
  return {
    type: 'alarm',
    triggered: true,
    kind,
    deviceIds: ids.filter(Boolean),
    deviceType: message.device_type || (kind === 'fire' ? 'smoke' : ''),
    endsAt: Date.parse(message.end_at) || null,
  };
}

module.exports = {
  parseAlarm, kindLabel, typeLabel, alarmText, deviceName,
};
