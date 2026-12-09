/* Run with: npx tsx test/whatsappIdentity.test.ts */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { contactIdentityUpdate, isPhoneHidden, normalizeUsername } from '../src/utils/whatsappIdentity';

const LID = '159356255514747@lid';
// How the inbox files a hidden-number customer today: identifier the LID, "phone" its digits.
const hidden = (name: string, attrs: Record<string, unknown> = {}) => ({
  name,
  identifier: LID,
  phone_number: '+159356255514747',
  additional_attributes: attrs,
});

test('usernames are read with or without "@", and nothing else passes for one', () => {
  assert.equal(normalizeUsername('@Vane_Santander'), 'Vane_Santander');
  assert.equal(normalizeUsername(' linav89 '), 'linav89');
  assert.equal(normalizeUsername('lina.v_89'), 'lina.v_89');
  for (const value of ['', '@', 'Lina V', 'a/b', null, undefined, 42]) assert.equal(normalizeUsername(value), null);
});

test('the phone counts as hidden only for a LID contact without a real number', () => {
  assert.equal(isPhoneHidden(hidden('x')), true);
  assert.equal(isPhoneHidden({ identifier: LID, phone_number: null }), true);
  assert.equal(isPhoneHidden({ identifier: LID, phone_number: '+573105592543' }), false);
  assert.equal(isPhoneHidden({ identifier: '573105592543@s.whatsapp.net', phone_number: '+573105592543' }), false);
});

test('a hidden-number contact with an automatic name takes the @username, like WhatsApp', () => {
  // Staging account 12: the inbox showed only "🧚" where WhatsApp shows "@Vane_Santander".
  assert.deepEqual(contactIdentityUpdate(hidden('🧚'), { username: 'Vane_Santander', whatsappName: '🧚' }), {
    name: '@Vane_Santander',
    additional_attributes: {
      social_whatsapp_user_name: 'Vane_Santander',
      social_profiles: { whatsapp: 'Vane_Santander' },
      whatsapp_name: '🧚',
      logicfy_auto_name: '@Vane_Santander',
    },
  });
  // Named after its ID, or after the bare username a contact sync wrote.
  assert.equal(contactIdentityUpdate(hidden('159356255514747'), { username: 'vane' })?.name, '@vane');
  assert.equal(contactIdentityUpdate(hidden('vane'), { username: 'vane' })?.name, '@vane');
  assert.equal(contactIdentityUpdate(hidden(''), { username: 'vane' })?.name, '@vane');
});

test('a name the team typed is never replaced', () => {
  const renamed = contactIdentityUpdate(hidden('Vanessa (obra)', { whatsapp_name: '🧚' }), {
    username: 'Vane_Santander',
    whatsappName: '🧚',
  });
  assert.deepEqual(renamed, {
    additional_attributes: {
      social_whatsapp_user_name: 'Vane_Santander',
      social_profiles: { whatsapp: 'Vane_Santander' },
    },
  });

  // After an automatic @username, a rename is recorded as the team's: no later change touches it.
  const afterRename = hidden('Vanessa', { logicfy_auto_name: '@old', social_whatsapp_user_name: 'old' });
  assert.equal(contactIdentityUpdate(afterRename, { username: 'new' })?.name, undefined);
});

test('an automatic @username follows a username change', () => {
  const contact = hidden('@old', {
    logicfy_auto_name: '@old',
    social_whatsapp_user_name: 'old',
    social_profiles: { whatsapp: 'old', instagram: 'vane.ig' },
  });
  assert.deepEqual(contactIdentityUpdate(contact, { username: 'new' }), {
    name: '@new',
    additional_attributes: {
      social_whatsapp_user_name: 'new',
      social_profiles: { whatsapp: 'new', instagram: 'vane.ig' },
      logicfy_auto_name: '@new',
    },
  });
});

test('a visible phone keeps the WhatsApp name as the title; the username is still stored', () => {
  const contact = {
    name: 'Lina V',
    identifier: '573105592543@s.whatsapp.net',
    phone_number: '+573105592543',
    additional_attributes: {},
  };
  assert.deepEqual(contactIdentityUpdate(contact, { username: 'linav89', whatsappName: 'Lina V' }), {
    additional_attributes: {
      social_whatsapp_user_name: 'linav89',
      social_profiles: { whatsapp: 'linav89' },
      whatsapp_name: 'Lina V',
    },
  });
});

test('nothing new means no update, and a known username alone is enough to rename', () => {
  const known = hidden('@vane', { social_whatsapp_user_name: 'vane', whatsapp_name: '🧚', logicfy_auto_name: '@vane' });
  assert.equal(contactIdentityUpdate(known, { username: 'vane', whatsappName: '🧚' }), null);
  assert.equal(contactIdentityUpdate(known, {}), null);
  assert.equal(contactIdentityUpdate(hidden('🧚', { social_profiles: { whatsapp: 'vane' } }), { whatsappName: '🧚' })?.name, '@vane');
});
