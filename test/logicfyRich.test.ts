/* Run with: npx tsx test/logicfyRich.test.ts */
// LOGICFY (owner, 2026-12-17): shapes copied from real messages on the staging gateway.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { attachCardMedia, buildLogicfyRich, parseVcard, pickedReplyText } from '../src/utils/logicfyRich';

test('a shared contact: name and its WhatsApp number', () => {
  const result = buildLogicfyRich({
    contactMessage: {
      vcard:
        'BEGIN:VCARD\nVERSION:3.0\nN:;Jhon Sanchez;;;\nFN:Jhon Sanchez\nTEL;type=CELL;type=VOICE;waid=573104480946:+573104480946\nEND:VCARD',
      displayName: 'Jhon Sanchez',
    },
  });
  assert.deepEqual(result.rich, {
    v: 1,
    kind: 'contacts',
    contacts: [{ name: 'Jhon Sanchez', phones: [{ number: '+573104480946', wa_id: '573104480946' }] }],
  });
  assert.deepEqual(result.cardMedia, []);
});

test('two contacts at once: company, labels, a number without WhatsApp', () => {
  const result = buildLogicfyRich({
    contactsArrayMessage: {
      displayName: '2 contactos',
      contacts: [
        {
          displayName: 'DON🐷 CHICHARRÓN',
          vcard:
            'BEGIN:VCARD\nVERSION:3.0\nN:CHICHARRÓN;DON🐷;;;\nFN:DON🐷 CHICHARRÓN\nORG:Don chicharrón cali\nTITLE:\nitem1.TEL;waid=573126970581:+57 312 6970581\nitem1.X-ABLabel:Teléfono\nitem2.TEL:3126970581\nitem2.X-ABLabel:Teléfono\nEND:VCARD',
        },
        {
          displayName: 'Don Chicharrón',
          vcard:
            'BEGIN:VCARD\nVERSION:3.0\nN:Chicharrón;Don;;;\nFN:Don Chicharrón\nitem1.TEL;waid=573108621235:+57 310 8621235\nitem1.X-ABLabel:Teléfono\nEND:VCARD',
        },
      ],
    },
  });
  assert.equal(result.rich.kind, 'contacts');
  if (result.rich.kind !== 'contacts') return;
  assert.deepEqual(result.rich.contacts[0], {
    name: 'DON🐷 CHICHARRÓN',
    org: 'Don chicharrón cali',
    phones: [
      { number: '+57 312 6970581', wa_id: '573126970581', label: 'Teléfono' },
      { number: '3126970581', label: 'Teléfono' },
    ],
  });
  assert.equal(result.rich.contacts[1].name, 'Don Chicharrón');
});

test('a vCard without FN uses N, then the name WhatsApp shows', () => {
  assert.equal(parseVcard('BEGIN:VCARD\nN:Pérez;Ana;;;\nTEL:+571\nEND:VCARD').name, 'Ana Pérez');
  assert.equal(parseVcard('BEGIN:VCARD\nTEL:+571\nEND:VCARD', 'Ana').name, 'Ana');
  assert.equal(parseVcard('BEGIN:VCARD\nTEL:+571\nEND:VCARD').name, '+571');
});

test('a location and a live location', () => {
  const location = buildLogicfyRich({
    locationMessage: {
      jpegThumbnail: 'x',
      degreesLatitude: 3.40629506111145,
      degreesLongitude: -76.53709411621094,
      name: 'Parque',
      address: 'Cra 56',
    },
  });
  assert.deepEqual(location.rich, {
    v: 1,
    kind: 'location',
    lat: 3.40629506111145,
    lng: -76.53709411621094,
    name: 'Parque',
    address: 'Cra 56',
  });
  const live = buildLogicfyRich({
    liveLocationMessage: { degreesLatitude: 3.4063, degreesLongitude: -76.537, sequenceNumber: { low: 1, high: 2 } },
  });
  assert.deepEqual(live.rich, { v: 1, kind: 'location', lat: 3.4063, lng: -76.537, live: true });
});

const productCard = {
  header: {
    productMessage: {
      product: {
        title: 'Smartwatch NX22 GPS AMOLED Llamadas',
        retailerId: '48356310384873',
        description: 'Paga en línea, a cuotas o contra entrega.',
        currencyCode: 'COP',
        productImage: { url: 'https://mmg.whatsapp.net/x.enc', mediaKey: 'KEY', mimetype: 'image/jpeg' },
        priceAmount1000: { low: 279900000, high: 0, unsigned: false },
      },
      businessOwnerJid: '573215966986@s.whatsapp.net',
    },
    hasMediaAttachment: true,
  },
  nativeFlowMessage: {
    buttons: [
      {
        name: 'cta_url',
        buttonParamsJson: JSON.stringify({ display_text: 'Comprar', url: 'https://micompra.com.co/products/nx22' }),
      },
    ],
  },
};

test('a product carousel template: body, then each card with picture, title, price and button', () => {
  const result = buildLogicfyRich({
    templateMessage: {
      templateId: '885207841351246',
      interactiveMessageTemplate: {
        body: { text: '✨ Paga contra entrega, a cuotas, PSE, débito o crédito' },
        header: { title: '' },
        carouselMessage: { cards: [productCard, productCard], messageVersion: 1, carouselCardType: 1 },
      },
    },
  });
  assert.equal(result.rich.kind, 'interactive');
  if (result.rich.kind !== 'interactive') return;
  assert.equal(result.rich.body, '✨ Paga contra entrega, a cuotas, PSE, débito o crédito');
  assert.equal(result.rich.header, undefined);
  assert.deepEqual(result.rich.cards[0], {
    title: 'Smartwatch NX22 GPS AMOLED Llamadas',
    body: 'Paga en línea, a cuotas o contra entrega.',
    price: 279900,
    currency: 'COP',
    buttons: [{ kind: 'url', text: 'Comprar', url: 'https://micompra.com.co/products/nx22' }],
  });
  assert.equal(result.cardMedia.length, 2);
  assert.equal(result.cardMedia[0].kind, 'image');
  assert.equal(result.cardMedia[0].node.mediaKey, 'KEY');

  // The first picture did not download; the second is the message's attachment 1.
  const placed = attachCardMedia(result, [null, 1]);
  if (placed.kind !== 'interactive') return;
  assert.equal(placed.cards[0].media, undefined);
  assert.deepEqual(placed.cards[1].media, { kind: 'image', attachment: 1 });
  assert.equal(placed.display_only_from, 1);
});

test('a template with an image header, footer and link button', () => {
  const result = buildLogicfyRich({
    templateMessage: {
      interactiveMessageTemplate: {
        body: { text: 'Oferta' },
        footer: { text: 'Cancela cuando quieras' },
        header: { imageMessage: { mediaKey: 'K' }, hasMediaAttachment: true },
        nativeFlowMessage: {
          buttons: [
            { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: 'Comprar', url: 'https://x.test/a_b' }) },
            { name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: 'Copiar', copy_code: 'DESC10' }) },
            { name: 'cta_call', buttonParamsJson: JSON.stringify({ display_text: 'Llamar', phone_number: '+57300' }) },
            { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'No gracias', id: '1' }) },
          ],
        },
      },
    },
  });
  assert.deepEqual(result.rich, {
    v: 1,
    kind: 'interactive',
    header: { kind: 'media' },
    body: 'Oferta',
    footer: 'Cancela cuando quieras',
    buttons: [
      { kind: 'url', text: 'Comprar', url: 'https://x.test/a_b' },
      { kind: 'copy_code', text: 'Copiar', code: 'DESC10' },
      { kind: 'phone', text: 'Llamar', phone: '+57300' },
      { kind: 'quick_reply', text: 'No gracias' },
    ],
  });
});

test('a hydrated template keeps its title, body and buttons', () => {
  const result = buildLogicfyRich({
    templateMessage: {
      hydratedTemplate: {
        hydratedTitleText: 'Factura',
        hydratedContentText: 'Vence mañana',
        hydratedFooterText: 'Banco',
        hydratedButtons: [
          { urlButton: { displayText: 'Pagar', url: 'https://pay.test' } },
          { callButton: { displayText: 'Llamar', phoneNumber: '+573001112222' } },
          { quickReplyButton: { displayText: 'Ya pagué' } },
        ],
      },
    },
  });
  assert.deepEqual(result.rich, {
    v: 1,
    kind: 'interactive',
    header: { kind: 'text', text: 'Factura' },
    body: 'Vence mañana',
    footer: 'Banco',
    buttons: [
      { kind: 'url', text: 'Pagar', url: 'https://pay.test' },
      { kind: 'phone', text: 'Llamar', phone: '+573001112222' },
      { kind: 'quick_reply', text: 'Ya pagué' },
    ],
  });
});

test('a list message: its button and rows', () => {
  const result = buildLogicfyRich({
    listMessage: {
      listType: 1,
      buttonText: 'Elige la opción',
      description: 'Selecciona la jornada que prefieres para tu cita:',
      sections: [{ rows: [{ rowId: '1', title: 'Mañana' }, { rowId: '2', title: 'Tarde' }, { rowId: '3', title: 'Noche' }] }],
    },
  });
  assert.deepEqual(result.rich, {
    v: 1,
    kind: 'interactive',
    buttons: [],
    body: 'Selecciona la jornada que prefieres para tu cita:',
    list: {
      button: 'Elige la opción',
      sections: [
        {
          title: undefined,
          rows: [
            { title: 'Mañana', description: undefined },
            { title: 'Tarde', description: undefined },
            { title: 'Noche', description: undefined },
          ],
        },
      ],
    },
  });
});

test('an old buttons message becomes quick replies', () => {
  const result = buildLogicfyRich({
    buttonsMessage: {
      headerType: 1,
      contentText: '¿Qué te gustaría hacer hoy? Elige una opción para continuar:',
      buttons: [
        { type: 1, buttonId: 'a', buttonText: { displayText: 'Conocer Piyion' } },
        { type: 1, buttonId: 'b', buttonText: { displayText: 'Soporte técnico' } },
      ],
    },
  });
  assert.deepEqual(result.rich, {
    v: 1,
    kind: 'interactive',
    buttons: [
      { kind: 'quick_reply', text: 'Conocer Piyion' },
      { kind: 'quick_reply', text: 'Soporte técnico' },
    ],
    body: '¿Qué te gustaría hacer hoy? Elige una opción para continuar:',
  });
});

test('a single product in the header is drawn as one card', () => {
  const result = buildLogicfyRich({ interactiveMessage: { body: { text: 'Mira' }, ...productCard } });
  if (result.rich.kind !== 'interactive') return assert.fail('not interactive');
  assert.equal(result.rich.body, 'Mira');
  assert.deepEqual(result.rich.buttons, []);
  assert.equal(result.rich.cards.length, 1);
  assert.equal(result.rich.cards[0].buttons[0].text, 'Comprar');
  assert.equal(result.cardMedia[0].kind, 'image');
});

test('ordinary messages and unknown shapes give nothing; replies give the picked text', () => {
  assert.equal(buildLogicfyRich({ conversation: 'hola' }), null);
  assert.equal(buildLogicfyRich({ interactiveMessage: { nativeFlowMessage: { buttons: [] } } }), null);
  assert.equal(buildLogicfyRich(undefined), null);
  assert.equal(pickedReplyText({ listResponseMessage: { title: 'Tarde' } }), 'Tarde');
  assert.equal(pickedReplyText({ buttonsResponseMessage: { selectedDisplayText: 'Soporte técnico' } }), 'Soporte técnico');
  assert.equal(pickedReplyText({ conversation: 'x' }), '');
});

test('the text kept beside a list or a buttons message reads like the message', async () => {
  const { richPlainText } = await import('../src/utils/logicfyRich');
  const list = buildLogicfyRich({
    listMessage: {
      buttonText: 'Elige',
      description: 'Selecciona la jornada:',
      sections: [{ rows: [{ title: 'Mañana' }, { title: 'Tarde', description: '2 a 6' }] }],
    },
  });
  assert.equal(richPlainText(list.rich), 'Selecciona la jornada:\n\n• Mañana\n• Tarde — 2 a 6');
  const carousel = buildLogicfyRich({
    templateMessage: { interactiveMessageTemplate: { body: { text: 'Novedades' }, carouselMessage: { cards: [productCard] } } },
  });
  assert.equal(
    richPlainText(carousel.rich),
    'Novedades\n\n*Smartwatch NX22 GPS AMOLED Llamadas*\nCOP 279.900\nPaga en línea, a cuotas o contra entrega.\nComprar: https://micompra.com.co/products/nx22',
  );
});
