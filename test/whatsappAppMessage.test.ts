/* Run with: npx tsx test/whatsappAppMessage.test.ts */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ChatwootService } from '../src/api/integrations/chatbot/chatwoot/services/chatwoot.service';

// Which messages eventWhatsapp tells createMessage were typed in the WhatsApp app (its 10th argument,
// which becomes content_attributes.logicfy_whatsapp_app). Chatwoot is replaced by a recorder.
const makeService = (stored?: any) => {
  const service: any = Object.create(ChatwootService.prototype);
  const calls: any[][] = [];
  service.logger = { info: () => undefined, warn: () => undefined, error: () => undefined, verbose: () => undefined };
  service.provider = { accountId: 1 };
  service.waMonitor = { waInstances: { line: {} } };
  service.clientCw = async () => ({});
  service.prismaRepository = { message: { findFirst: async () => null } };
  service.createConversationWithRetry = async () => 77;
  service.getMessageByKeyId = async () => stored;
  service.createMessage = async (...args: any[]) => {
    calls.push(args);
    return { id: 1 };
  };
  return { service, calls };
};

const TYPED_IN_APP = 9;

const text = (fromMe: boolean) => ({
  key: { id: 'ABC', remoteJid: '573215966986@s.whatsapp.net', fromMe },
  messageType: 'conversation',
  message: { conversation: 'En el momento no contamos con disponibilidad' },
});

const storedMessage = (fromMe: boolean) => ({
  key: { id: 'ABC', remoteJid: '573215966986@s.whatsapp.net', fromMe },
  chatwootConversationId: 77,
  chatwootMessageId: 5,
});

const edit = { key: { id: 'ABC' }, editedMessage: { conversation: 'Ya tenemos disponibilidad' } };

test('a message the business typed in the WhatsApp app is marked', async () => {
  const { service, calls } = makeService();
  await service.eventWhatsapp('messages.upsert', { instanceName: 'line' }, text(true));
  assert.equal(calls[0][3], 'outgoing');
  assert.equal(calls[0][TYPED_IN_APP], true);
});

test("a customer's message and our own sends are not marked", async () => {
  const incoming = makeService();
  await incoming.service.eventWhatsapp('messages.upsert', { instanceName: 'line' }, text(false));
  assert.ok(!incoming.calls[0][TYPED_IN_APP]);

  const own = makeService();
  await own.service.eventWhatsapp('send.message', { instanceName: 'line' }, text(true));
  assert.ok(!own.calls[0][TYPED_IN_APP]);
});

test('an edit made in the WhatsApp app of one of our messages is marked', async () => {
  const { service, calls } = makeService(storedMessage(true));
  await service.eventWhatsapp('messages.edit', { instanceName: 'line' }, edit);
  assert.equal(calls[0][3], 'outgoing');
  assert.equal(calls[0][TYPED_IN_APP], true);
});

test("an edit made from Chatwoot, and a customer's edit, are not marked", async () => {
  const fromChatwoot = makeService(storedMessage(true));
  await fromChatwoot.service.eventWhatsapp('send.message.update', { instanceName: 'line' }, edit);
  assert.ok(!fromChatwoot.calls[0][TYPED_IN_APP]);

  const customer = makeService(storedMessage(false));
  await customer.service.eventWhatsapp('messages.edit', { instanceName: 'line' }, edit);
  assert.equal(customer.calls[0][3], 'incoming');
  assert.ok(!customer.calls[0][TYPED_IN_APP]);
});
