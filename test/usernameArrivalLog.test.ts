/* Run with: npx tsx test/usernameArrivalLog.test.ts */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createUsernameArrivalCounter } from '../src/utils/usernameArrivalLog';

test('counts 1:1 and group messages with and without a username attribute, by name only', () => {
  const lines: string[] = [];
  const counter = createUsernameArrivalCounter((line) => lines.push(line));
  counter.count({ attrs: { from: '5511@s.whatsapp.net', id: '1', peer_recipient_username: 'secret.handle' } });
  counter.count({ attrs: { from: '4530@lid', id: '2' } });
  counter.count({ attrs: { from: '1@g.us', id: '3', participant: '4530@lid', participant_username: 'other.handle' } });
  counter.count({ attrs: { from: 'status@broadcast', id: '4', participant_username: 'x' } });
  counter.count({ attrs: { from: '120@newsletter', id: '5' } });
  counter.count(undefined);
  counter.flush();
  assert.deepEqual(lines, [
    '[usernames] 1:1 messages: 2 (with a username attribute: 1); group messages: 1 (with a username attribute: 1); ' +
      'attributes seen: peer_recipient_username=1 participant_username=1',
  ]);
  assert.ok(!lines[0].includes('handle'), 'values are never logged');
});

test('a quiet period prints nothing, and each flush starts a new count', () => {
  const lines: string[] = [];
  const counter = createUsernameArrivalCounter((line) => lines.push(line));
  counter.flush();
  assert.equal(lines.length, 0);
  counter.count({ attrs: { from: '1@g.us', id: '1' } });
  counter.flush();
  counter.flush();
  assert.deepEqual(lines, [
    '[usernames] 1:1 messages: 0 (with a username attribute: 0); group messages: 1 (with a username attribute: 0); attributes seen: none',
  ]);
});
