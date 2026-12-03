/* Run with: npx tsx test/sendErrorNote.test.ts */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import i18next from '../src/utils/i18n';
import { isLineDownError, publicErrorText, sendErrorNote } from '../src/utils/sendErrorNote';

test('Baileys "Connection Closed" means the line is down', () => {
  assert.equal(isLineDownError(new Error('Connection Closed')), true);
  assert.equal(isLineDownError({ message: 'Connection Closed', output: { statusCode: 428 } }), true);
});

test('a missing instance means the line is down', () => {
  // Django deletes the instance on a remote disconnect, so this is the usual case.
  assert.equal(isLineDownError('Instance not found'), true);
});

test('a session that is not open means the line is down, whatever the error says', () => {
  assert.equal(isLineDownError(undefined, 'close'), true);
  assert.equal(isLineDownError(new Error('timed out'), 'connecting'), true);
});

test('other failures on an open line are not called a disconnection', () => {
  assert.equal(isLineDownError(new Error('Media upload failed'), 'open'), false);
  assert.equal(isLineDownError(undefined, 'open'), false);
  assert.equal(isLineDownError(undefined), false);
});

test('the disconnected note carries no error detail', () => {
  assert.deepEqual(sendErrorNote(new Error('Connection Closed')), {
    key: 'cw.message.notsentDisconnected',
    options: { error: '' },
  });
});

test('another failure keeps its reason in italics', () => {
  assert.deepEqual(sendErrorNote(new Error('Media upload failed'), 'open'), {
    key: 'cw.message.notsent',
    options: { error: '_Media upload failed_' },
  });
  assert.deepEqual(sendErrorNote(undefined, 'open'), { key: 'cw.message.notsent', options: { error: '' } });
});

test('every shipped language has both notes, calm and without the siren', () => {
  for (const lng of ['en', 'es', 'pt-BR']) {
    const t = i18next.getFixedT(lng);
    const down = t('cw.message.notsentDisconnected');
    const other = t('cw.message.notsent', { error: '_x_' });
    assert.notEqual(down, 'cw.message.notsentDisconnected', `${lng} is missing the disconnected note`);
    assert.ok(!down.includes('🚨') && !other.includes('🚨'), `${lng} still has the siren`);
    assert.ok(other.endsWith('_x_'), `${lng} lost the error detail`);
  }
  assert.equal(i18next.getFixedT('en')('cw.message.notsentDisconnected'), 'Not sent: this WhatsApp line was disconnected.');
});

test('a note never names Evolution API, Chatwoot or the internal instance (2026-12-03)', () => {
  assert.equal(publicErrorText('Evolution API error: media too large'), 'media too large');
  assert.equal(publicErrorText('Chatwoot refused it'), 'logicfy refused it');
  assert.equal(publicErrorText('The "logicfy-chat-User1-8e2d6a21" instance failed'), 'The instance failed');
  const note = sendErrorNote(new Error('Evolution API error: media too large'), 'open');
  assert.deepEqual(note, { key: 'cw.message.notsent', options: { error: '_media too large_' } });
});
