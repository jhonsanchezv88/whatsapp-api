/* Run with: npx tsx test/albumPhotos.test.ts */
// LOGICFY (owner, 2026-12-17): photos sent as an album reach the inbox. Shapes as stored on the
// production gateway (associatedChildMessage → imageMessage / videoMessage).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ChatwootService } from '../src/api/integrations/chatbot/chatwoot/services/chatwoot.service';

const makeService = () => {
  const service: any = Object.create(ChatwootService.prototype);
  const calls: { text: any[]; media: any[]; downloads: any[] } = { text: [], media: [], downloads: [] };
  service.logger = { info: () => undefined, warn: () => undefined, error: () => undefined, verbose: () => undefined };
  service.provider = {};
  service.configService = { get: () => ({}) };
  service.waMonitor = {
    waInstances: {
      line: {
        getBase64FromMediaMessage: async (data: any) => {
          calls.downloads.push(data);
          return { base64: Buffer.from('jpeg').toString('base64'), mimetype: 'image/jpeg' };
        },
      },
    },
  };
  service.clientCw = async () => ({});
  service.prismaRepository = { message: { findFirst: async () => null } };
  service.createConversationWithRetry = async () => 77;
  service.createMessage = async (...args: any[]) => {
    calls.text.push(args);
    return { id: 1 };
  };
  service.sendData = async (...args: any[]) => {
    calls.media.push(args);
    return { id: 2 };
  };
  return { service, calls };
};

const albumChild = (inner: any) => ({
  key: { id: 'CHILD1', remoteJid: '573001112233@s.whatsapp.net', fromMe: false },
  messageType: 'associatedChildMessage',
  message: {
    associatedChildMessage: { message: { ...inner, messageContextInfo: { messageAssociation: { associationType: 1 } } } },
    messageContextInfo: {},
  },
});

test('a photo of an album is sent like any photo, with its caption', async () => {
  const { service, calls } = makeService();
  const raw = albumChild({ imageMessage: { mediaKey: 'K', mimetype: 'image/jpeg', caption: 'Comprobante' } });
  const sent = await service.eventWhatsapp('messages.upsert', { instanceName: 'line' }, raw);

  assert.deepEqual(sent, { id: 2 });
  assert.equal(calls.media.length, 1);
  assert.equal(calls.media[0][3], 'incoming');
  assert.equal(calls.media[0][4], 'Comprobante');
  // The photo inside was downloaded, not the wrapper.
  assert.ok(calls.downloads[0].message.message.imageMessage);
  // The raw message the caller saves is left as it came.
  assert.equal(raw.messageType, 'associatedChildMessage');
  assert.ok(raw.message.associatedChildMessage);
});

test('a video of an album is sent as a video', async () => {
  const { service, calls } = makeService();
  await service.eventWhatsapp(
    'messages.upsert',
    { instanceName: 'line' },
    albumChild({ videoMessage: { mediaKey: 'K', mimetype: 'video/mp4' } }),
  );
  assert.equal(calls.media.length, 1);
  assert.ok(calls.downloads[0].message.message.videoMessage);
});

test("the album's own header sends nothing", async () => {
  const { service, calls } = makeService();
  await service.eventWhatsapp(
    'messages.upsert',
    { instanceName: 'line' },
    {
      key: { id: 'ALBUM', remoteJid: '573001112233@s.whatsapp.net', fromMe: false },
      messageType: 'albumMessage',
      message: { albumMessage: { expectedImageCount: 4 } },
    },
  );
  assert.equal(calls.media.length + calls.text.length, 0);
});
