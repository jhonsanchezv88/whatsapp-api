/* Run with: npx tsx test/logicfyRichEvent.test.ts */
// LOGICFY (2026-12-17): the real eventWhatsapp sends special messages with logicfy_rich; Chatwoot
// and WhatsApp are replaced by recorders, as in templateMessageEvent.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ChatwootService } from '../src/api/integrations/chatbot/chatwoot/services/chatwoot.service';

const makeService = (download: (data: any) => Promise<any>) => {
  const service: any = Object.create(ChatwootService.prototype);
  const calls: { text: any[]; media: any[]; downloads: any[] } = { text: [], media: [], downloads: [] };
  service.logger = { info: () => undefined, warn: () => undefined, error: () => undefined, verbose: () => undefined };
  service.provider = {};
  service.waMonitor = {
    waInstances: {
      line: {
        getBase64FromMediaMessage: async (data: any) => {
          calls.downloads.push(data);
          return download(data);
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

const message = (messageType: string, content: any) => ({
  key: { id: 'XYZ', remoteJid: '573215966986@s.whatsapp.net', fromMe: false },
  messageType,
  message: { [messageType]: content },
});

const cta = (text: string, url: string) => ({
  name: 'cta_url',
  buttonParamsJson: JSON.stringify({ display_text: text, url }),
});

test('an interactive message with link buttons reaches the inbox with its text and structure', async () => {
  const { service, calls } = makeService(async () => null);
  await service.eventWhatsapp(
    'messages.upsert',
    { instanceName: 'line' },
    message('interactiveMessage', {
      body: { text: 'Tu pedido está listo' },
      nativeFlowMessage: { buttons: [cta('Ver pedido', 'https://shop.test/1')] },
    }),
  );
  assert.equal(calls.text.length, 1);
  assert.equal(calls.text[0][2], 'Tu pedido está listo\n\nVer pedido: https://shop.test/1');
  const body = calls.text[0][6];
  assert.equal(body.logicfyRich.kind, 'interactive');
  assert.deepEqual(body.logicfyRich.buttons, [{ kind: 'url', text: 'Ver pedido', url: 'https://shop.test/1' }]);
});

test('a carousel sends its card pictures as attachments, in card order', async () => {
  const { service, calls } = makeService(async () => ({ base64: Buffer.from('jpeg').toString('base64'), mimetype: 'image/jpeg' }));
  const card = (title: string, mediaKey?: string) => ({
    header: {
      productMessage: {
        product: {
          title,
          currencyCode: 'COP',
          priceAmount1000: 279900000,
          ...(mediaKey ? { productImage: { mediaKey } } : {}),
        },
      },
    },
    nativeFlowMessage: { buttons: [cta('Comprar', `https://x.test/${title}`)] },
  });
  await service.eventWhatsapp(
    'messages.upsert',
    { instanceName: 'line' },
    message('templateMessage', {
      interactiveMessageTemplate: {
        body: { text: 'Novedades' },
        carouselMessage: { cards: [card('A'), card('B', 'K1'), card('C', 'K2')] },
      },
    }),
  );
  // No header file: the first picture is the message's file, the second an extra one.
  assert.equal(calls.text.length, 0);
  assert.equal(calls.media.length, 1);
  assert.equal(calls.downloads.length, 2);
  const body = calls.media[0][6];
  assert.equal(body.logicfyExtraFiles.length, 1);
  const cards = body.logicfyRich.cards;
  assert.equal(cards[0].media, undefined);
  assert.deepEqual(cards[1].media, { kind: 'image', attachment: 0 });
  assert.deepEqual(cards[2].media, { kind: 'image', attachment: 1 });
  assert.equal(body.logicfyRich.display_only_from, 0);
});

test('a list arrives with readable text instead of "*List Menu:*"', async () => {
  const { service, calls } = makeService(async () => null);
  await service.eventWhatsapp(
    'messages.upsert',
    { instanceName: 'line' },
    message('listMessage', {
      buttonText: 'Elige',
      description: 'Selecciona la jornada:',
      sections: [{ rows: [{ title: 'Mañana', rowId: '1' }] }],
    }),
  );
  assert.equal(calls.text[0][2], 'Selecciona la jornada:\n\n• Mañana');
  assert.equal(calls.text[0][6].logicfyRich.list.button, 'Elige');
});
