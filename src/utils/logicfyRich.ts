// LOGICFY (owner, 2026-12-17): the structure of WhatsApp's special messages, so the inbox can draw
// them as WhatsApp does instead of the text this gateway makes of them.
//
// The text stays what it was (the AI, the search and the conversation list read it); this goes
// along as `content_attributes.logicfy_rich` (Chatwoot `logicfy/utils/richMessage.js`):
// - contacts (contactMessage / contactsArrayMessage): name, company, phone numbers.
// - location (locationMessage / liveLocationMessage): coordinates, name, address, live or not.
// - interactive: a template, a buttons or list message, or a product carousel from a business:
//   header, body, footer, buttons (link, call, copy code, quick reply), the list's sections, and
//   the carousel's cards (picture, title, price, buttons).
//
// Pictures: a template's header picture is the message's attachment, as before (`header.kind
// 'media'`). A card's picture (or a single product's) is downloaded by the caller and sent as a
// further attachment; `cardMedia` lists those nodes in card order and `attachCardMedia` writes
// where each one landed. Shapes come from real messages (staging gateway, 2026-12-17): see
// test/logicfyRich.test.ts.

export type RichButton = {
  kind: 'url' | 'phone' | 'copy_code' | 'quick_reply' | 'other';
  text: string;
  url?: string;
  phone?: string;
  code?: string;
};

export type RichCard = {
  title?: string;
  body?: string;
  footer?: string;
  price?: number;
  currency?: string;
  product_url?: string;
  media?: { kind: 'image' | 'video'; attachment: number } | null;
  buttons: RichButton[];
};

export type RichContact = {
  name: string;
  org?: string;
  phones: { number: string; wa_id?: string; label?: string }[];
};

export type LogicfyRich =
  | { v: 1; kind: 'contacts'; contacts: RichContact[] }
  | {
      v: 1;
      kind: 'location';
      lat: number;
      lng: number;
      name?: string;
      address?: string;
      url?: string;
      caption?: string;
      live?: boolean;
    }
  | {
      v: 1;
      kind: 'interactive';
      header?: { kind: 'text'; text: string } | { kind: 'media' };
      body?: string;
      footer?: string;
      buttons: RichButton[];
      list?: { button: string; sections: { title?: string; rows: { title: string; description?: string }[] }[] };
      cards?: RichCard[];
      // Attachments from this index on are only the cards' pictures: logicfy's AI skips them.
      display_only_from?: number;
    };

export type RichResult = { rich: LogicfyRich; cardMedia: ({ kind: 'image' | 'video'; node: any } | null)[] };

const MAX_TEXT = 4000;
const MAX_CARDS = 10;
const MAX_CONTACTS = 20;

const clean = (value: unknown, max = MAX_TEXT): string =>
  typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim().slice(0, max) : '';

// Protobuf longs reach us as numbers, Long objects ({ low, high }) or strings.
const toNumber = (value: any): number | null => {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return Number.isFinite(Number(value)) ? Number(value) : null;
  if (typeof value?.toNumber === 'function') return value.toNumber();
  if (typeof value === 'object' && 'low' in value) {
    const low = value.low >>> 0;
    return (value.high || 0) * 4294967296 + low;
  }
  return null;
};

// ─── Contacts ─────────────────────────────────────────────────────
const unescapeVcard = (value: string) => value.replace(/\\([,;:\\])/g, '$1').replace(/\\n/gi, '\n');

/** One vCard: FN (or N, or the name WhatsApp shows), ORG, and every TEL with its WhatsApp id and label. */
export function parseVcard(vcard: string, displayName = ''): RichContact {
  // Folded lines (RFC 6350): a line starting with a space continues the previous one.
  const lines = String(vcard || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n');
  const labels: Record<string, string> = {};
  const tels: { group: string; params: string; value: string }[] = [];
  let fullName = '';
  let structured = '';
  let org = '';
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const left = line.slice(0, colon);
    const value = line.slice(colon + 1).trim();
    const dot = left.indexOf('.');
    const group = dot > 0 && !left.slice(0, dot).includes(';') ? left.slice(0, dot) : '';
    const rest = group ? left.slice(dot + 1) : left;
    const [name, ...params] = rest.split(';');
    const key = name.toUpperCase();
    if (key === 'FN') fullName = unescapeVcard(value);
    else if (key === 'N') structured = unescapeVcard(value.split(';').reverse().filter(Boolean).join(' '));
    else if (key === 'ORG') org = unescapeVcard(value.split(';').filter(Boolean).join(' '));
    else if (key === 'TEL') tels.push({ group, params: params.join(';'), value });
    else if (key === 'X-ABLABEL' && group) labels[group] = unescapeVcard(value);
  }
  const phones = tels
    .map(({ group, params, value }) => {
      const waId = /waid=(\d+)/i.exec(params)?.[1];
      const phone: { number: string; wa_id?: string; label?: string } = { number: clean(value, 40) };
      if (waId) phone.wa_id = waId;
      if (group && labels[group]) phone.label = clean(labels[group], 40);
      return phone;
    })
    .filter((phone) => phone.number || phone.wa_id);
  const contact: RichContact = {
    name: clean(fullName || structured || displayName, 200) || clean(phones[0]?.number, 40),
    phones,
  };
  if (org) contact.org = clean(org, 200);
  return contact;
}

const contactsRich = (msg: any): LogicfyRich | null => {
  if (msg?.contactMessage?.vcard) {
    return { v: 1, kind: 'contacts', contacts: [parseVcard(msg.contactMessage.vcard, msg.contactMessage.displayName)] };
  }
  const list = msg?.contactsArrayMessage?.contacts;
  if (Array.isArray(list) && list.length) {
    const contacts = list
      .slice(0, MAX_CONTACTS)
      .filter((contact: any) => contact?.vcard)
      .map((contact: any) => parseVcard(contact.vcard, contact.displayName));
    return contacts.length ? { v: 1, kind: 'contacts', contacts } : null;
  }
  return null;
};

// ─── Location ─────────────────────────────────────────────────────
const locationRich = (msg: any): LogicfyRich | null => {
  const live = !!msg?.liveLocationMessage;
  const location = msg?.locationMessage || msg?.liveLocationMessage;
  if (!location) return null;
  const lat = toNumber(location.degreesLatitude);
  const lng = toNumber(location.degreesLongitude);
  if (lat === null || lng === null) return null;
  const rich: LogicfyRich = { v: 1, kind: 'location', lat, lng };
  const name = clean(location.name, 300);
  const address = clean(location.address, 500);
  const url = clean(location.url, 2000);
  const caption = clean(location.caption || location.comment, 1000);
  if (name) rich.name = name;
  if (address) rich.address = address;
  if (/^https?:\/\//i.test(url)) rich.url = url;
  if (caption) rich.caption = caption;
  if (live) rich.live = true;
  return rich;
};

// ─── Buttons ──────────────────────────────────────────────────────
const parseJson = (value: unknown): any => {
  try {
    return typeof value === 'string' ? JSON.parse(value) : {};
  } catch {
    return {};
  }
};

/** A native-flow button (templates, interactive messages, carousel cards). */
export function nativeFlowButton(button: any): RichButton | null {
  const params = parseJson(button?.buttonParamsJson);
  const text = clean(params.display_text, 100);
  switch (button?.name) {
    case 'cta_url': {
      const url = clean(params.url, 2000);
      return text || url ? { kind: 'url', text: text || url, url } : null;
    }
    case 'cta_call': {
      const phone = clean(params.phone_number || params.phoneNumber, 40);
      return text || phone ? { kind: 'phone', text: text || phone, phone } : null;
    }
    case 'cta_copy': {
      const code = clean(params.copy_code || params.code, 200);
      return { kind: 'copy_code', text: text || '', code };
    }
    case 'quick_reply':
      return text ? { kind: 'quick_reply', text } : null;
    default:
      return text ? { kind: 'other', text } : null;
  }
}

const nativeFlowButtons = (holder: any): RichButton[] =>
  (holder?.nativeFlowMessage?.buttons || []).map(nativeFlowButton).filter(Boolean);

const hydratedButton = (button: any): RichButton | null => {
  if (button?.urlButton) {
    const url = clean(button.urlButton.url, 2000);
    const text = clean(button.urlButton.displayText, 100) || url;
    return text ? { kind: 'url', text, url } : null;
  }
  if (button?.callButton) {
    const phone = clean(button.callButton.phoneNumber, 40);
    const text = clean(button.callButton.displayText, 100) || phone;
    return text ? { kind: 'phone', text, phone } : null;
  }
  const text = clean(button?.quickReplyButton?.displayText, 100);
  return text ? { kind: 'quick_reply', text } : null;
};

// ─── Cards (a carousel, or one product) ───────────────────────────
type CardMedia = { kind: 'image' | 'video'; node: any } | null;

const mediaOf = (header: any): CardMedia => {
  const product = header?.productMessage?.product;
  if (product?.productImage?.mediaKey) return { kind: 'image', node: product.productImage };
  if (header?.imageMessage?.mediaKey) return { kind: 'image', node: header.imageMessage };
  if (header?.videoMessage?.mediaKey) return { kind: 'video', node: header.videoMessage };
  return null;
};

const cardOf = (card: any): { card: RichCard; media: CardMedia } => {
  const product = card?.header?.productMessage?.product;
  const result: RichCard = { buttons: nativeFlowButtons(card) };
  const title = clean(product?.title, 300) || clean(card?.header?.title, 300);
  const body = clean(card?.body?.text) || clean(product?.description, 1000);
  const footer = clean(card?.footer?.text, 500);
  if (title) result.title = title;
  if (body && body !== title) result.body = body;
  if (footer) result.footer = footer;
  const thousandths = toNumber(product?.priceAmount1000);
  if (thousandths !== null) {
    result.price = thousandths / 1000;
    const currency = clean(product?.currencyCode, 10);
    if (currency) result.currency = currency;
  }
  const productUrl = clean(product?.url, 2000);
  if (/^https?:\/\//i.test(productUrl)) result.product_url = productUrl;
  return { card: result, media: mediaOf(card?.header) };
};

// ─── Interactive ──────────────────────────────────────────────────
const hasMediaHeader = (holder: any): boolean =>
  ['imageMessage', 'videoMessage', 'documentMessage'].some((type) => !!holder?.[type]?.mediaKey);

/** An interactive message or an interactive template (header, body, footer, buttons, carousel). */
const interactiveRich = (node: any): RichResult => {
  const cards = (node?.carouselMessage?.cards || []).slice(0, MAX_CARDS).map(cardOf);
  const product = node?.header?.productMessage?.product ? cardOf({ ...node, body: undefined }) : null;
  const rich: Extract<LogicfyRich, { kind: 'interactive' }> = {
    v: 1,
    kind: 'interactive',
    buttons: product ? [] : nativeFlowButtons(node),
  };
  const title = clean(node?.header?.title, 300);
  if (hasMediaHeader(node?.header)) rich.header = { kind: 'media' };
  else if (title && !product) rich.header = { kind: 'text', text: title };
  const body = clean(node?.body?.text);
  const footer = clean(node?.footer?.text, 500);
  if (body) rich.body = body;
  if (footer) rich.footer = footer;
  // One product in the header is drawn like a carousel card, as WhatsApp does.
  const all = product ? [product, ...cards] : cards;
  if (all.length) rich.cards = all.map((entry: { card: RichCard }) => entry.card);
  return { rich, cardMedia: all.map((entry: { media: CardMedia }) => entry.media) };
};

const hydratedRich = (template: any): RichResult => {
  const rich: Extract<LogicfyRich, { kind: 'interactive' }> = {
    v: 1,
    kind: 'interactive',
    buttons: (template?.hydratedButtons || []).map(hydratedButton).filter(Boolean),
  };
  const title = clean(template?.hydratedTitleText, 300);
  if (hasMediaHeader(template)) rich.header = { kind: 'media' };
  else if (title) rich.header = { kind: 'text', text: title };
  const body = clean(template?.hydratedContentText);
  const footer = clean(template?.hydratedFooterText, 500);
  if (body) rich.body = body;
  if (footer) rich.footer = footer;
  return { rich, cardMedia: [] };
};

const listRich = (list: any): RichResult => {
  const sections = (list?.sections || [])
    .map((section: any) => ({
      title: clean(section?.title, 200) || undefined,
      rows: (section?.rows || [])
        .map((row: any) => ({
          title: clean(row?.title, 200),
          description: clean(row?.description, 500) || undefined,
        }))
        .filter((row: any) => row.title),
    }))
    .filter((section: any) => section.rows.length);
  const rich: Extract<LogicfyRich, { kind: 'interactive' }> = { v: 1, kind: 'interactive', buttons: [] };
  const title = clean(list?.title, 300);
  const body = clean(list?.description);
  const footer = clean(list?.footerText, 500);
  if (title) rich.header = { kind: 'text', text: title };
  if (body) rich.body = body;
  if (footer) rich.footer = footer;
  rich.list = { button: clean(list?.buttonText, 100), sections };
  return { rich, cardMedia: [] };
};

const buttonsRich = (message: any): RichResult => {
  const rich: Extract<LogicfyRich, { kind: 'interactive' }> = {
    v: 1,
    kind: 'interactive',
    buttons: (message?.buttons || [])
      .map((button: any) => clean(button?.buttonText?.displayText, 100))
      .filter(Boolean)
      .map((text: string) => ({ kind: 'quick_reply', text })),
  };
  const title = clean(message?.text, 300);
  if (hasMediaHeader(message)) rich.header = { kind: 'media' };
  else if (title) rich.header = { kind: 'text', text: title };
  const body = clean(message?.contentText);
  const footer = clean(message?.footerText, 500);
  if (body) rich.body = body;
  if (footer) rich.footer = footer;
  return { rich, cardMedia: [] };
};

/** A product sent from a catalog (productMessage): one card. */
const productRich = (message: any): RichResult | null => {
  if (!message?.product) return null;
  const { card, media } = cardOf({ header: { productMessage: message } });
  const rich: Extract<LogicfyRich, { kind: 'interactive' }> = { v: 1, kind: 'interactive', buttons: [], cards: [card] };
  const body = clean(message?.body);
  const footer = clean(message?.footer, 500);
  if (body) rich.body = body;
  if (footer) rich.footer = footer;
  return { rich, cardMedia: [media] };
};

const isEmptyInteractive = (rich: LogicfyRich): boolean =>
  rich.kind === 'interactive' &&
  !rich.body &&
  !rich.header &&
  !rich.buttons.length &&
  !rich.cards?.length &&
  !rich.list?.sections.length;

/**
 * The structure of a special message (`body.message`, ephemeral wrappers already removed), or null
 * for an ordinary one. Never throws: a shape it does not know is left to the text path.
 */
export function buildLogicfyRich(msg: any): RichResult | null {
  try {
    const plain = contactsRich(msg) || locationRich(msg);
    if (plain) return { rich: plain, cardMedia: [] };
    let result: RichResult | null = null;
    const template = msg?.templateMessage;
    if (template?.interactiveMessageTemplate) result = interactiveRich(template.interactiveMessageTemplate);
    else if (template?.hydratedTemplate || template?.hydratedFourRowTemplate)
      result = hydratedRich(template.hydratedTemplate || template.hydratedFourRowTemplate);
    else if (msg?.interactiveMessage) result = interactiveRich(msg.interactiveMessage);
    else if (msg?.listMessage) result = listRich(msg.listMessage);
    else if (msg?.buttonsMessage) result = buttonsRich(msg.buttonsMessage);
    else if (msg?.productMessage) result = productRich(msg.productMessage);
    if (!result || isEmptyInteractive(result.rich)) return null;
    return result;
  } catch {
    return null;
  }
}

/** The answer a customer picked (a list row, a button): its text, as WhatsApp shows it. */
export function pickedReplyText(msg: any): string {
  return (
    clean(msg?.listResponseMessage?.title, 500) ||
    clean(msg?.buttonsResponseMessage?.selectedDisplayText, 500) ||
    clean(msg?.templateButtonReplyMessage?.selectedDisplayText, 500) ||
    clean(msg?.interactiveResponseMessage?.body?.text, 1000)
  );
}

/**
 * Writes where each card's picture landed among the message's attachments (`indexes[i]`, null when
 * it did not download) and from which attachment on they are only pictures for the cards.
 */
export function attachCardMedia(result: RichResult, indexes: (number | null)[]): LogicfyRich {
  const { rich } = result;
  if (rich.kind !== 'interactive' || !rich.cards) return rich;
  const cards = rich.cards.map((card, i) => {
    const media = result.cardMedia[i];
    const attachment = indexes[i];
    return media && typeof attachment === 'number' ? { ...card, media: { kind: media.kind, attachment } } : card;
  });
  const placed = indexes.filter((index): index is number => typeof index === 'number');
  return placed.length ? { ...rich, cards, display_only_from: Math.min(...placed) } : { ...rich, cards };
}

/**
 * The text a message keeps beside its structure (the AI, the search and the conversation list read
 * it), in WhatsApp formatting: used where the old text was missing or unreadable (old buttons
 * messages, lists "*List Menu:* _Title_: Unknown…", products).
 */
export function richPlainText(rich: LogicfyRich): string {
  if (rich.kind !== 'interactive') return '';
  const blocks: string[] = [];
  if (rich.header?.kind === 'text') blocks.push(`*${rich.header.text}*`);
  if (rich.body) blocks.push(rich.body);
  for (const card of rich.cards || []) {
    const price =
      typeof card.price === 'number'
        ? `${card.currency ? `${card.currency} ` : ''}${card.price.toLocaleString('es-CO')}`
        : '';
    blocks.push(
      [
        card.title ? `*${card.title}*` : '',
        price,
        card.body && card.body !== rich.body ? card.body : '',
        ...card.buttons.map(buttonLine),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  if (rich.footer) blocks.push(rich.footer);
  const rows = (rich.list?.sections || []).flatMap((section) => [
    ...(section.title ? [`*${section.title}*`] : []),
    ...section.rows.map((row) => `• ${row.title}${row.description ? ` — ${row.description}` : ''}`),
  ]);
  if (rows.length) blocks.push(rows.join('\n'));
  const buttons = rich.buttons.map(buttonLine).filter(Boolean);
  if (buttons.length) blocks.push(buttons.join('\n'));
  return blocks.filter(Boolean).join('\n\n');
}

function buttonLine(button: RichButton): string {
  const target = button.url || button.phone || button.code || '';
  return target && target !== button.text ? `${button.text}: ${target}` : button.text;
}
