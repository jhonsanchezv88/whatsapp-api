import { InstanceDto } from '@api/dto/instance.dto';
import { Options, Quoted, SendAudioDto, SendMediaDto, SendStickerDto, SendTextDto } from '@api/dto/sendMessage.dto';
import { ChatwootDto } from '@api/integrations/chatbot/chatwoot/dto/chatwoot.dto';
import { postgresClient } from '@api/integrations/chatbot/chatwoot/libs/postgres.client';
import { chatwootImport } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-import-helper';
import { PrismaRepository } from '@api/repository/repository.service';
import { CacheService } from '@api/services/cache.service';
import { WAMonitoringService } from '@api/services/monitor.service';
import { Events } from '@api/types/wa.types';
import { Chatwoot, ConfigService, Database, HttpServer } from '@config/env.config';
import { Logger } from '@config/logger.config';
import ChatwootClient, {
  ChatwootAPIConfig,
  contact,
  contact_inboxes,
  conversation,
  conversation_show,
  generic_id,
  inbox,
} from '@figuro/chatwoot-sdk';
import { request as chatwootRequest } from '@figuro/chatwoot-sdk/dist/core/request';
import { Chatwoot as ChatwootModel, Contact as ContactModel, Message as MessageModel } from '@prisma/client';
import { createJid } from '@utils/createJid';
import { DocumentPreview, documentPreviewFromAttributes } from '@utils/documentPreview';
import i18next from '@utils/i18n';
import { logicfyMediaInfo, logicfyMediaMaxBytes } from '@utils/logicfyMediaSize';
import { attachCardMedia, buildLogicfyRich, pickedReplyText, richPlainText } from '@utils/logicfyRich';
import { messageLogSummary } from '@utils/logRedaction';
import { sendErrorNote } from '@utils/sendErrorNote';
import { sendTelemetry } from '@utils/sendTelemetry';
import { flattenTemplateMessage } from '@utils/templateMessage';
import { contactIdentityUpdate, isPhoneHidden, normalizeUsername, WhatsAppIdentity } from '@utils/whatsappIdentity';
import axios from 'axios';
import { downloadContentFromMessage, WAMessageContent, WAMessageKey } from 'baileys';
import dayjs from 'dayjs';
import FormData from 'form-data';
import { Jimp, JimpMime } from 'jimp';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import Long from 'long';
import mimeTypes from 'mime-types';
import path from 'path';
import sharp from 'sharp';
import { Readable } from 'stream';

// LOGICFY (2026-12-08): how often an existing contact's WhatsApp picture is asked for
// again when they write (see createConversation).
const PROFILE_PICTURE_RECHECK_SECONDS = 24 * 60 * 60;
// LOGICFY: how long a WhatsApp username (or WhatsApp's "none") is trusted before a
// hidden-number customer's next message asks again. Usernames can change.
const WHATSAPP_USERNAME_RECHECK_SECONDS = 24 * 60 * 60;

interface ChatwootMessage {
  messageId?: number;
  inboxId?: number;
  conversationId?: number;
  contactInboxSourceId?: string;
  isRead?: boolean;
}

export class ChatwootService {
  private readonly logger = new Logger('ChatwootService');

  // Lock polling delay
  private readonly LOCK_POLLING_DELAY_MS = 300; // Delay between lock status checks

  private provider: any;

  // LOGICFY (2026-12-07): the send still running for each chat (instance:chat), so the next
  // message to the same chat waits for it. Shared by every ChatwootService instance.
  private static readonly chatSendChains = new Map<string, Promise<void>>();
  // A send that hangs must not hold the chat forever.
  private static readonly CHAT_SEND_WAIT_MS = 120_000;

  /**
   * Runs `send` after the previous send to the same chat has finished (or failed, or waited
   * CHAT_SEND_WAIT_MS), so messages reach WhatsApp in the order Chatwoot's webhooks arrive.
   * Different chats still send side by side.
   */
  private async inChatSendOrder<T>(key: string, send: () => Promise<T>): Promise<T> {
    const chains = ChatwootService.chatSendChains;
    const previous = chains.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = previous.then(() => current);
    chains.set(key, chain);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      previous,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ChatwootService.CHAT_SEND_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    try {
      return await send();
    } finally {
      release();
      if (chains.get(key) === chain) chains.delete(key);
    }
  }

  constructor(
    private readonly waMonitor: WAMonitoringService,
    private readonly configService: ConfigService,
    private readonly prismaRepository: PrismaRepository,
    private readonly cache: CacheService,
  ) {}

  private pgClient = postgresClient.getChatwootConnection();

  private async getProvider(instance: InstanceDto): Promise<ChatwootModel | null> {
    const cacheKey = `${instance.instanceName}:getProvider`;
    if (await this.cache.has(cacheKey)) {
      const provider = (await this.cache.get(cacheKey)) as ChatwootModel;

      return provider;
    }

    const provider = await this.waMonitor.waInstances[instance.instanceName]?.findChatwoot();

    if (!provider) {
      this.logger.warn('provider not found');
      return null;
    }

    this.cache.set(cacheKey, provider);

    return provider;
  }

  private async clientCw(instance: InstanceDto) {
    const provider = await this.getProvider(instance);

    if (!provider) {
      this.logger.error('provider not found');
      return null;
    }

    this.provider = provider;

    const client = new ChatwootClient({
      config: this.getClientCwConfig(),
    });

    return client;
  }

  public getClientCwConfig(): ChatwootAPIConfig & { nameInbox: string; mergeBrazilContacts: boolean } {
    return {
      basePath: this.provider.url,
      with_credentials: true,
      credentials: 'include',
      token: this.provider.token,
      nameInbox: this.provider.nameInbox,
      mergeBrazilContacts: this.provider.mergeBrazilContacts,
    };
  }

  public getCache() {
    return this.cache;
  }

  public async create(instance: InstanceDto, data: ChatwootDto) {
    await this.waMonitor.waInstances[instance.instanceName].setChatwoot(data);

    if (data.autoCreate) {
      this.logger.log('Auto create chatwoot instance');
      const urlServer = this.configService.get<HttpServer>('SERVER').URL;

      await this.initInstanceChatwoot(
        instance,
        data.nameInbox ?? instance.instanceName.split('-cwId-')[0],
        `${urlServer}/chatwoot/webhook/${encodeURIComponent(instance.instanceName)}`,
        true,
        data.number,
        data.organization,
        data.logo,
      );
    }
    return data;
  }

  public async find(instance: InstanceDto): Promise<ChatwootDto> {
    try {
      return await this.waMonitor.waInstances[instance.instanceName].findChatwoot();
    } catch {
      this.logger.error('chatwoot not found');
      return { enabled: null, url: '' };
    }
  }

  public async getContact(instance: InstanceDto, id: number) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    if (!id) {
      this.logger.warn('id is required');
      return null;
    }

    const contact = await client.contact.getContactable({
      accountId: this.provider.accountId,
      id,
    });

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    return contact;
  }

  public async initInstanceChatwoot(
    instance: InstanceDto,
    inboxName: string,
    webhookUrl: string,
    qrcode: boolean,
    number: string,
    organization?: string,
    logo?: string,
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const findInbox: any = await client.inboxes.list({
      accountId: this.provider.accountId,
    });

    // LOGICFY: only a Channel::Api inbox can be "ours". A website widget, Cloud API or
    // Instagram inbox that happens to carry the same name must not stop us from creating
    // the API inbox — and must never be adopted below.
    const checkDuplicate = findInbox.payload.some((inbox) => inbox.name === inboxName && this.isApiInbox(inbox));

    let inboxId: number;

    this.logger.log('Creating chatwoot inbox');
    if (!checkDuplicate) {
      const data = {
        type: 'api',
        webhook_url: webhookUrl,
      };

      const inbox = await client.inboxes.create({
        accountId: this.provider.accountId,
        data: {
          name: inboxName,
          channel: data as any,
        },
      });

      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      inboxId = inbox.id;
    } else {
      const inbox = findInbox.payload.find((inbox) => inbox.name === inboxName && this.isApiInbox(inbox));

      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      inboxId = inbox.id;
    }
    this.logger.log(`Inbox created - inboxId: ${inboxId}`);

    if (!this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT) {
      this.logger.log('Chatwoot bot contact is disabled');

      return true;
    }

    this.logger.log('Creating chatwoot bot contact');
    const contact =
      (await this.findContact(instance, '123456')) ||
      ((await this.createContact(
        instance,
        '123456',
        inboxId,
        false,
        organization ? organization : 'EvolutionAPI',
        logo ? logo : 'https://evolution-api.com/files/evolution-api-favicon.png',
      )) as any);

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const contactId = contact.id || contact.payload.contact.id;
    this.logger.log(`Contact created - contactId: ${contactId}`);

    if (qrcode) {
      this.logger.log('QR code enabled');
      const data = {
        contact_id: contactId.toString(),
        inbox_id: inboxId.toString(),
      };

      const conversation = await client.conversations.create({
        accountId: this.provider.accountId,
        data,
      });

      if (!conversation) {
        this.logger.warn('conversation not found');
        return null;
      }

      let contentMsg = 'init';

      if (number) {
        contentMsg = `init:${number}`;
      }

      const message = await client.messages.create({
        accountId: this.provider.accountId,
        conversationId: conversation.id,
        data: {
          content: contentMsg,
          message_type: 'outgoing',
        },
      });

      if (!message) {
        this.logger.warn('conversation not found');
        return null;
      }
      this.logger.log('Init message sent');
    }

    return true;
  }

  public async createContact(
    instance: InstanceDto,
    phoneNumber: string,
    inboxId: number,
    isGroup: boolean,
    name?: string,
    avatar_url?: string,
    jid?: string,
    // LOGICFY: false for a group member known only by LID, whose digits are no phone.
    withPhone = true,
  ) {
    try {
      const client = await this.clientCw(instance);

      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      let data: any = {};
      if (!isGroup) {
        data = {
          inbox_id: inboxId,
          name: name || phoneNumber,
          identifier: jid,
          avatar_url: avatar_url,
        };

        if (withPhone && ((jid && jid.includes('@')) || !jid)) {
          data['phone_number'] = `+${phoneNumber}`;
        }
      } else {
        data = {
          inbox_id: inboxId,
          name: name || phoneNumber,
          identifier: phoneNumber,
          avatar_url: avatar_url,
        };
      }

      const contact = await client.contacts.create({
        accountId: this.provider.accountId,
        data,
      });

      if (!contact) {
        this.logger.warn('contact not found');
        return null;
      }

      const findContact = await this.findContact(instance, phoneNumber);

      const contactId = findContact?.id;

      await this.addLabelToContact(this.provider.nameInbox, contactId);

      return contact;
    } catch (error) {
      if ((error.status === 422 || error.response?.status === 422) && jid) {
        this.logger.warn(`Contact with identifier ${jid} creation failed (422). Checking if it already exists...`);
        const existingContact = await this.findContactByIdentifier(instance, jid);
        if (existingContact) {
          const contactId = existingContact.id;
          await this.addLabelToContact(this.provider.nameInbox, contactId);
          return existingContact;
        }
      }

      this.logger.error('Error creating contact');
      console.log(error);
      return null;
    }
  }

  /**
   * LOGICFY (2026-12-09): a picture WhatsApp says changed (or was removed), for a person or
   * a group, applied to the inbox contact at once instead of at the next message after the
   * once-a-day re-check. `pictureUrl` null removes the avatar. The re-check then starts
   * from this answer. Contacts that are not in the inbox are left alone.
   */
  public async updateContactPicture(instance: InstanceDto, jid: string, pictureUrl: string | null) {
    const byIdentifier = jid.endsWith('@g.us') || jid.endsWith('@lid');
    const contact = byIdentifier
      ? await this.findContactByIdentifier(instance, jid)
      : jid.endsWith('@s.whatsapp.net')
        ? await this.findContact(instance, jid.split('@')[0].split(':')[0])
        : null;
    if (!contact?.id) return;

    const pictureFile = (url?: string | null) => (url || '').split('#')[0].split('?')[0].split('/').pop() || '';
    if (pictureFile(pictureUrl) && pictureFile(pictureUrl) === pictureFile(contact.thumbnail)) return;
    if (!pictureUrl && !contact.thumbnail) return;

    await this.updateContact(instance, contact.id, pictureUrl ? { avatar_url: pictureUrl } : { avatar: null });
    await this.cache.set(
      `${instance.instanceName}:profilePictureChecked-${jid}`,
      true,
      PROFILE_PICTURE_RECHECK_SECONDS,
    );
    this.logger.info(
      `LOGICFY: contact ${contact.id} (${jid}) picture ${pictureUrl ? 'updated' : 'removed'} (WhatsApp change)`,
    );
  }

  /**
   * LOGICFY (2026-12-09): WhatsApp usernames, so the inbox can follow WhatsApp's title for a
   * customer whose number is hidden (see utils/whatsappIdentity.ts). One cache per gateway
   * and JID, filled by every source: group messages (`participantUsername`), the business's
   * own 1:1 messages (`remoteJidUsername`), WhatsApp's contact sync, and a direct lookup.
   * Returns true when the username is new or changed.
   */
  public async rememberWhatsAppUsername(instance: InstanceDto, jid: string, username: string | null) {
    const key = `${instance.instanceName}:whatsappUsername-${jid}`;
    const known = (await this.cache.get(key)) as { username: string | null } | undefined;
    await this.cache.set(key, { username }, WHATSAPP_USERNAME_RECHECK_SECONDS);
    return !known || known.username !== username;
  }

  /** The username we know for `jid`; asks WhatsApp (once a day) only when `lookUp` is set. */
  private async knownWhatsAppUsername(instance: InstanceDto, jid: string, lookUp: boolean) {
    const key = `${instance.instanceName}:whatsappUsername-${jid}`;
    const known = (await this.cache.get(key)) as { username: string | null } | undefined;
    if (known) return known.username;
    if (!lookUp) return null;

    const answer = await this.waMonitor.waInstances[instance.instanceName]?.whatsappUsername?.(jid);
    if (!answer || answer.lookupFailed) return null;
    const username = normalizeUsername(answer.username);
    await this.rememberWhatsAppUsername(instance, jid, username);
    this.logger.info(`LOGICFY: username lookup for ${jid}: ${username ? 'found' : 'none'}`);
    return username;
  }

  /** Applies the naming rule to one inbox contact; does nothing when nothing changes. */
  public async applyWhatsAppIdentity(instance: InstanceDto, contact: any, identity: WhatsAppIdentity) {
    if (!contact?.id) return;
    const update = contactIdentityUpdate(contact, identity);
    if (!update) return;
    await this.updateContact(instance, contact.id, update);
    if (update.name) {
      this.logger.info(`LOGICFY: contact ${contact.id} (${contact.identifier}) named after its WhatsApp username`);
    }
  }

  /**
   * A username WhatsApp told us about outside a 1:1 message (a group message, the contact
   * sync). Applied to the inbox contact at once when it is new, so the name does not wait for
   * that customer's next message. Contacts that are not in the inbox are left alone.
   */
  public async noteWhatsAppUsername(instance: InstanceDto, jids: string[], rawUsername: unknown) {
    const username = normalizeUsername(rawUsername);
    if (!username) return;
    for (const jid of [...new Set(jids.filter(Boolean))]) {
      if (!(await this.rememberWhatsAppUsername(instance, jid, username))) continue;
      const contact = jid.endsWith('@lid')
        ? await this.findContactByIdentifier(instance, jid)
        : jid.endsWith('@s.whatsapp.net')
          ? await this.findContact(instance, jid.split('@')[0].split(':')[0])
          : null;
      await this.applyWhatsAppIdentity(instance, contact, { username });
    }
  }

  public async updateContact(instance: InstanceDto, id: number, data: any) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    if (!id) {
      this.logger.warn('id is required');
      return null;
    }

    try {
      const contact = await client.contacts.update({
        accountId: this.provider.accountId,
        id,
        data,
      });

      return contact;
    } catch {
      return null;
    }
  }

  public async addLabelToContact(nameInbox: string, contactId: number) {
    try {
      const uri = this.configService.get<Chatwoot>('CHATWOOT').IMPORT.DATABASE.CONNECTION.URI;

      if (!uri) return false;

      const sqlTags = `SELECT id, taggings_count FROM tags WHERE name = $1 LIMIT 1`;
      const tagData = (await this.pgClient.query(sqlTags, [nameInbox]))?.rows[0];
      let tagId = tagData?.id;
      const taggingsCount = tagData?.taggings_count || 0;

      const sqlTag = `INSERT INTO tags (name, taggings_count) 
                      VALUES ($1, $2) 
                      ON CONFLICT (name) 
                      DO UPDATE SET taggings_count = tags.taggings_count + 1 
                      RETURNING id`;

      tagId = (await this.pgClient.query(sqlTag, [nameInbox, taggingsCount + 1]))?.rows[0]?.id;

      const sqlCheckTagging = `SELECT 1 FROM taggings 
                               WHERE tag_id = $1 AND taggable_type = 'Contact' AND taggable_id = $2 AND context = 'labels' LIMIT 1`;

      const taggingExists = (await this.pgClient.query(sqlCheckTagging, [tagId, contactId]))?.rowCount > 0;

      if (!taggingExists) {
        const sqlInsertLabel = `INSERT INTO taggings (tag_id, taggable_type, taggable_id, context, created_at) 
                                VALUES ($1, 'Contact', $2, 'labels', NOW())`;

        await this.pgClient.query(sqlInsertLabel, [tagId, contactId]);
      }

      return true;
    } catch {
      return false;
    }
  }

  public async findContactByIdentifier(instance: InstanceDto, identifier: string) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    // LOGICFY: this used to call `(client as any).get('contacts/search', …)` and
    // `.post('contacts/filter', …)` — but ChatwootClient has no generic get/post
    // methods, so EVERY call threw `TypeError: t.get is not a function`. The
    // TypeError escaped createContact's 422 fallback, failed all five
    // createConversation retries, and inbound messages from existing LID contacts
    // were DROPPED (production 2026-09-03, User271/User219 instances). Use the
    // same SDK/raw-request patterns findContact() uses, and degrade to null
    // ("not found") instead of throwing.
    try {
      const contact = (await client.contacts.search({
        accountId: this.provider.accountId,
        q: identifier,
      })) as any;
      const bySearch = contact?.payload?.find((c: any) => c?.identifier === identifier);
      if (bySearch) {
        return bySearch;
      }
    } catch (error) {
      this.logger.warn(`findContactByIdentifier: search failed for ${identifier}: ${error}`);
    }

    try {
      const contactByAttr = (await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/contacts/filter`,
        body: {
          payload: [
            {
              attribute_key: 'identifier',
              filter_operator: 'equal_to',
              values: [identifier],
              query_operator: null,
            },
          ],
        },
      })) as any;
      if (contactByAttr?.payload?.length > 0) {
        return contactByAttr.payload.find((c: any) => c?.identifier === identifier) ?? contactByAttr.payload[0];
      }
    } catch (error) {
      this.logger.warn(`findContactByIdentifier: filter failed for ${identifier}: ${error}`);
    }

    return null;
  }

  /**
   * LOGICFY (owner, 2026-12-12): the inbox contact that carries this customer's WhatsApp username.
   * WhatsApp sometimes sends a customer's message with only their LID (always when the number is
   * hidden behind a username), and a customer saved by phone then got a second contact and
   * conversation (staging account 12: "UV Juan Pablo López" and "@jupalopez"; 23 pairs in
   * production). The same person can also come by phone after a LID contact exists, with no LID
   * in the message. The username is the link both ways: the chat app answers which contact of the
   * inbox has it (phone contacts first). null when the username is unknown or nobody has it.
   */
  private async findContactByWhatsAppUsername(
    instance: InstanceDto,
    inboxId: number,
    jid: string,
    lookUp: boolean,
    known?: string,
  ) {
    // Asking WhatsApp costs a query on the customer's first message, so only for a LID-only one
    // (the number hidden); otherwise a username already learned (contact sync, earlier messages).
    const username = known || (await this.knownWhatsAppUsername(instance, jid, lookUp));
    if (!username) return null;
    try {
      const answer = (await chatwootRequest(this.getClientCwConfig(), {
        method: 'GET',
        url: `/api/v1/accounts/${this.provider.accountId}/logicfy/whatsapp_username_contacts`,
        query: { username, inbox_id: inboxId },
      })) as any;
      return answer?.contact || null;
    } catch (error) {
      this.logger.warn(`LOGICFY: username contact lookup failed for ${jid}: ${error}`);
      return null;
    }
  }

  public async findContact(instance: InstanceDto, phoneNumber: string) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    let query: any;
    const isGroup = phoneNumber.includes('@g.us');

    if (!isGroup) {
      query = `+${phoneNumber}`;
    } else {
      query = phoneNumber;
    }

    let contact: any;

    if (isGroup) {
      contact = await client.contacts.search({
        accountId: this.provider.accountId,
        q: query,
      });
    } else {
      contact = await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/contacts/filter`,
        body: {
          payload: this.getFilterPayload(query),
        },
      });
    }

    if (!contact && contact?.payload?.length === 0) {
      this.logger.warn('contact not found');
      return null;
    }

    if (!isGroup) {
      return contact.payload.length > 1 ? this.findContactInContactList(contact.payload, query) : contact.payload[0];
    } else {
      return contact.payload.find((contact) => contact.identifier === query);
    }
  }

  private async mergeContacts(baseId: number, mergeId: number) {
    try {
      const contact = await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/actions/contact_merge`,
        body: {
          base_contact_id: baseId,
          mergee_contact_id: mergeId,
        },
      });

      return contact;
    } catch {
      this.logger.error('Error merging contacts');
      return null;
    }
  }

  private async mergeBrazilianContacts(contacts: any[]) {
    try {
      const contact = await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/actions/contact_merge`,
        body: {
          base_contact_id: contacts.find((contact) => contact.phone_number.length === 14)?.id,
          mergee_contact_id: contacts.find((contact) => contact.phone_number.length === 13)?.id,
        },
      });

      return contact;
    } catch {
      this.logger.error('Error merging contacts');
      return null;
    }
  }

  private findContactInContactList(contacts: any[], query: string) {
    const phoneNumbers = this.getNumbers(query);
    const searchableFields = this.getSearchableFields();

    // eslint-disable-next-line prettier/prettier
    if (contacts.length === 2 && this.getClientCwConfig().mergeBrazilContacts && query.startsWith('+55')) {
      const contact = this.mergeBrazilianContacts(contacts);
      if (contact) {
        return contact;
      }
    }

    const phone = phoneNumbers.reduce(
      (savedNumber, number) => (number.length > savedNumber.length ? number : savedNumber),
      '',
    );

    const contact_with9 = contacts.find((contact) => contact.phone_number === phone);
    if (contact_with9) {
      return contact_with9;
    }

    for (const contact of contacts) {
      for (const field of searchableFields) {
        if (contact[field] && phoneNumbers.includes(contact[field])) {
          return contact;
        }
      }
    }

    return null;
  }

  private getNumbers(query: string) {
    const numbers = [];
    numbers.push(query);

    if (query.startsWith('+55') && query.length === 14) {
      const withoutNine = query.slice(0, 5) + query.slice(6);
      numbers.push(withoutNine);
    } else if (query.startsWith('+55') && query.length === 13) {
      const withNine = query.slice(0, 5) + '9' + query.slice(5);
      numbers.push(withNine);
    }

    return numbers;
  }

  private getSearchableFields() {
    return ['phone_number'];
  }

  private getFilterPayload(query: string) {
    const filterPayload = [];

    const numbers = this.getNumbers(query);
    const fieldsToSearch = this.getSearchableFields();

    fieldsToSearch.forEach((field, index1) => {
      numbers.forEach((number, index2) => {
        const queryOperator = fieldsToSearch.length - 1 === index1 && numbers.length - 1 === index2 ? null : 'OR';
        filterPayload.push({
          attribute_key: field,
          filter_operator: 'equal_to',
          values: [number.replace('+', '')],
          query_operator: queryOperator,
        });
      });
    });

    return filterPayload;
  }

  /**
   * createConversation() swallows transport errors and returns null, and the
   * messages.upsert handler then drops the inbound message entirely. A single
   * transient Chatwoot failure (502/504 during a restart or a slow request)
   * therefore loses a customer message with no retry and no dead letter.
   *
   * Retry with exponential backoff before giving up. createConversation re-checks
   * its own cache on each call, so retrying is cheap when it succeeds.
   */
  // LOGICFY: Chatwoot fires the message webhook at commit, but the attachment's
  // upload to object storage can land moments LATER — the storage 404s if fetched
  // immediately. Over the public internet the extra latency hid the race; on Railway
  // private networking we fetch within ~300ms and lose it, so every real photo or
  // video sent from Chatwoot failed with AxiosError 404 and never reached WhatsApp
  // (staging conv 209, 2026-09-03 06:04Z — R2 returned 404 for a key that existed
  // seconds later). Waiting for the object with backoff closes the race; a Range
  // request keeps the probe cheap. On timeout we proceed anyway and let the existing
  // send-error handling fire, so a genuinely missing file still surfaces.
  private async waitForAttachment(url: string): Promise<void> {
    const delays = [0, 300, 700, 1500, 3000, 6000];
    for (let i = 0; i < delays.length; i++) {
      if (delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
      try {
        const res = await axios.get(url, {
          headers: { Range: 'bytes=0-0' },
          responseType: 'arraybuffer',
          validateStatus: () => true,
        });
        if (res.status < 400) {
          if (i > 0) {
            this.logger.info(`waitForAttachment: ready after ${i + 1} attempt(s)`);
          }
          return;
        }
        this.logger.warn(`waitForAttachment: ${res.status} for attachment (attempt ${i + 1}/${delays.length})`);
      } catch (error) {
        this.logger.warn(`waitForAttachment: ${error?.message} (attempt ${i + 1}/${delays.length})`);
      }
    }
  }

  private async createConversationWithRetry(instance: InstanceDto, body: any, attempts = 5): Promise<number | null> {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const conversationId = await this.createConversation(instance, body);

      if (conversationId) {
        if (attempt > 1) {
          this.logger.info(`createConversation succeeded on attempt ${attempt}/${attempts}`);
        }
        return conversationId;
      }

      if (attempt < attempts) {
        // Exponential backoff capped at 8s: 1s + 2s + 4s + 8s = 15s of cover, which
        // rides out proxy blips and most of a Chatwoot container restart. Deliberately
        // bounded — this runs inside the awaited messages.upsert handler, so waiting
        // longer would stall the instance's inbound pipeline behind one message.
        const backoffMs = Math.min(1000 * 2 ** (attempt - 1), 8000);
        this.logger.warn(
          `createConversation returned null (attempt ${attempt}/${attempts}) for ${body?.key?.remoteJid}; retrying in ${backoffMs}ms`,
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }

    return null;
  }

  public async createConversation(instance: InstanceDto, body: any) {
    const isLid = body.key.addressingMode === 'lid';
    const isGroup = body.key.remoteJid.endsWith('@g.us');
    // LOGICFY: remoteJidAlt is only present when WhatsApp (or the LID mapping store)
    // knows the phone behind the LID. For a LID-only sender it is undefined, and
    // `phoneNumber.split('@')` at the chatId derivation below crashed — five retries,
    // then DROPPED MESSAGE, for every inbound from an unmapped-LID customer
    // (staging conv 160, 2026-09-03 05:28Z). Falling back to the LID itself restores
    // the long-standing behaviour: the contact is filed under the LID, which the
    // whole logicfy pipeline already understands.
    const phoneNumber = isLid && !isGroup ? body.key.remoteJidAlt || body.key.remoteJid : body.key.remoteJid;
    const { remoteJid } = body.key;
    const cacheKey = `${instance.instanceName}:createConversation-${remoteJid}`;
    const lockKey = `${instance.instanceName}:lock:createConversation-${remoteJid}`;
    const maxWaitTime = 5000; // 5 seconds
    const client = await this.clientCw(instance);
    if (!client) return null;

    try {
      // Processa atualização de contatos já criados @lid
      if (phoneNumber && remoteJid && !isGroup) {
        const contact = await this.findContact(instance, phoneNumber.split('@')[0]);
        if (contact && contact.identifier !== remoteJid) {
          this.logger.verbose(
            `Identifier needs update: (contact.identifier: ${contact.identifier}, phoneNumber: ${phoneNumber}, body.key.remoteJidAlt: ${remoteJid}`,
          );
          const updateContact = await this.updateContact(instance, contact.id, {
            identifier: phoneNumber,
            phone_number: `+${phoneNumber.split('@')[0]}`,
          });

          if (updateContact === null) {
            const baseContact = await this.findContact(instance, phoneNumber.split('@')[0]);
            if (baseContact) {
              await this.mergeContacts(baseContact.id, contact.id);
              this.logger.verbose(
                `Merge contacts: (${baseContact.id}) ${baseContact.phone_number} and (${contact.id}) ${contact.phone_number}`,
              );
            }
          }
        }
      }
      this.logger.verbose(`--- Start createConversation ---`);
      this.logger.verbose(`Instance: ${JSON.stringify(instance)}`);

      // If it already exists in the cache, return conversationId
      if (await this.cache.has(cacheKey)) {
        const conversationId = (await this.cache.get(cacheKey)) as number;
        this.logger.verbose(`Found conversation to: ${phoneNumber}, conversation ID: ${conversationId}`);
        let conversationExists: any;
        try {
          conversationExists = await client.conversations.get({
            accountId: this.provider.accountId,
            conversationId: conversationId,
          });
          this.logger.verbose(
            `Conversation exists: ID: ${conversationExists.id} - Name: ${conversationExists.meta.sender.name} - Identifier: ${conversationExists.meta.sender.identifier}`,
          );
        } catch (error) {
          this.logger.error(`Error getting conversation: ${error}`);
          conversationExists = false;
        }
        // LOGICFY: the cached id may point at a conversation in the WRONG inbox — created
        // while getInbox() had matched a same-named non-API inbox (production account 370,
        // 2026-10-19: a website widget inbox named like the instance swallowed two WhatsApp
        // conversations, and every incoming message into them was refused with 422). Drop
        // it so the next message is filed in the inbox this instance really owns.
        if (conversationExists) {
          const ownInbox = await this.getInbox(instance);
          if (ownInbox && conversationExists.inbox_id && conversationExists.inbox_id !== ownInbox.id) {
            this.logger.warn(
              `Cached conversation ${conversationId} for ${remoteJid} is in inbox ${conversationExists.inbox_id}, ` +
                `not in this instance's inbox ${ownInbox.id} ("${ownInbox.name}"); forgetting it`,
            );
            conversationExists = false;
          }
        }
        if (!conversationExists) {
          this.logger.verbose('Conversation does not exist, re-calling createConversation');
          this.cache.delete(cacheKey);
          return await this.createConversation(instance, body);
        }
        return conversationId;
      }

      // If lock already exists, wait until release or timeout
      if (await this.cache.has(lockKey)) {
        this.logger.verbose(`Operação de criação já em andamento para ${remoteJid}, aguardando resultado...`);
        const start = Date.now();
        while (await this.cache.has(lockKey)) {
          if (Date.now() - start > maxWaitTime) {
            this.logger.warn(`Timeout aguardando lock para ${remoteJid}`);
            break;
          }
          await new Promise((res) => setTimeout(res, this.LOCK_POLLING_DELAY_MS));
          if (await this.cache.has(cacheKey)) {
            const conversationId = (await this.cache.get(cacheKey)) as number;
            this.logger.verbose(`Resolves creation of: ${remoteJid}, conversation ID: ${conversationId}`);
            return conversationId;
          }
        }
      }

      // Adquire lock
      await this.cache.set(lockKey, true, 30);
      this.logger.verbose(`Bloqueio adquirido para: ${lockKey}`);

      try {
        /*
        Double check after lock
        Utilizei uma nova verificação para evitar que outra thread execute entre o terminio do while e o set lock
        */
        if (await this.cache.has(cacheKey)) {
          return (await this.cache.get(cacheKey)) as number;
        }

        const chatId = isGroup ? remoteJid : phoneNumber.split('@')[0].split(':')[0];
        let nameContact = !body.key.fromMe ? body.pushName : chatId;
        const filterInbox = await this.getInbox(instance);
        if (!filterInbox) return null;

        if (isGroup) {
          this.logger.verbose(`Processing group conversation`);
          const group = await this.waMonitor.waInstances[instance.instanceName].client.groupMetadata(chatId);
          this.logger.verbose(`Group metadata: JID:${group.JID} - Subject:${group?.subject || group?.Name}`);

          nameContact = `${group.subject} (GROUP)`;

          // LOGICFY (2026-12-09): group members become contacts only when the inbox asks
          // for it ("Also add group members to Contacts", off by default), so people
          // who only write in groups do not fill the Contacts list.
          //
          // The sender used to be `isLid ? participantAlt : participant`. A member who
          // hides their number has no participantAlt, the undefined `.split` threw, and
          // after five retries the message was DROPPED (staging 2026-12-09, group
          // 120363412731683816@g.us, a video at 16:15). Fall back to the participant.
          const participantJid: string | undefined =
            (isLid && !body.key.fromMe && body.key.participantAlt) || body.key.participant;
          const addMembers = !!this.waMonitor.waInstances[instance.instanceName]?.localSettings?.groupMembersAsContacts;

          if (addMembers && participantJid && !body.key.fromMe) {
            const memberId = participantJid.split('@')[0].split(':')[0];
            const picture_url = await this.waMonitor.waInstances[instance.instanceName].profilePicture(
              participantJid.includes('@lid') ? participantJid : memberId,
            );
            this.logger.verbose(`Participant profile picture URL: ${JSON.stringify(picture_url)}`);
            const memberName = this.groupMemberName(body.pushName, participantJid);

            const findParticipant = await this.findContact(instance, memberId);

            if (findParticipant) {
              this.logger.verbose(
                `Found participant: ID:${findParticipant.id} - Name: ${findParticipant.name} - identifier: ${findParticipant.identifier}`,
              );
              if (memberName && (!findParticipant.name || findParticipant.name === chatId)) {
                await this.updateContact(instance, findParticipant.id, {
                  name: memberName,
                  avatar_url: picture_url?.profilePictureUrl || null,
                });
              }
            } else {
              await this.createContact(
                instance,
                memberId,
                filterInbox.id,
                false,
                memberName || memberId,
                picture_url?.profilePictureUrl || null,
                participantJid,
                !participantJid.includes('@lid'),
              );
            }
          }
        }

        // LOGICFY (2026-12-08): the contact's WhatsApp picture.
        // A LID-only customer (a WhatsApp username, the phone number hidden) is asked for
        // by the LID itself. `chatId` is only the LID's digits, and the phone JID built
        // from them does not exist: WhatsApp answers it with "no picture", so these
        // contacts never got one (staging account 12, "🧚‍♀️" 159356255514747@lid: the
        // LID JID returns her picture, the digits return null). The 2026-09-04 version
        // skipped the lookup altogether, because the fabricated JID also used to hang.
        // An existing contact is asked again at most once a day (a cache miss here is
        // every 30 minutes of activity); a new contact is always asked.
        const isLidOnly = isLid && !isGroup && !body.key.remoteJidAlt;
        const pictureTarget = isLidOnly ? remoteJid : chatId;
        const pictureCheckedKey = `${instance.instanceName}:profilePictureChecked-${remoteJid}`;
        const lookUpPicture = async (): Promise<{ profilePictureUrl?: string | null; lookupFailed?: boolean }> => {
          const result = await this.waMonitor.waInstances[instance.instanceName].profilePicture(pictureTarget);
          this.logger.verbose(`Contact profile picture URL: ${JSON.stringify(result)}`);
          if (result && !result.lookupFailed) {
            await this.cache.set(pictureCheckedKey, true, PROFILE_PICTURE_RECHECK_SECONDS);
          }
          return result || { profilePictureUrl: null, lookupFailed: true };
        };

        this.logger.verbose(`Searching contact for: ${chatId}`);
        let contact = await this.findContact(instance, chatId);

        // LOGICFY: a phone-addressed message can belong to a customer whose Chatwoot
        // contact is keyed by their LID (identifier "<lid>@lid", no phone_number) —
        // typically the owner's own fromMe reply to a LID-routed chat, where WhatsApp
        // reveals the phone even though the customer's messages never did. Without this
        // lookup a SECOND, phone-keyed contact + conversation was created next to the
        // one the AI conversation lives in (logicfy production conv #111/#112,
        // 2026-09-01). The Baileys layer stashes the LID in key.remoteJidLid before
        // swapping in the phone JID; use it to find and reuse the existing contact,
        // teaching it the phone number so future phone lookups also resolve to it.
        // The identifier deliberately stays "<lid>@lid": logicfy's manual LID delivery
        // locates the contact by that identifier, and changing it would split the
        // customer into two contacts all over again.
        if (!contact && !isGroup && body.key?.remoteJidLid) {
          const lidContact = await this.findContactByIdentifier(instance, body.key.remoteJidLid);
          if (lidContact) {
            this.logger.verbose(
              `LOGICFY: reusing LID-keyed contact ${lidContact.id} (${body.key.remoteJidLid}) for phone ${chatId}`,
            );
            // Cast: the SDK types contacts.update() as void, but it resolves with
            // the updated contact (updateContact also returns null on failure).
            const updatedContact = (await this.updateContact(instance, lidContact.id, {
              phone_number: `+${chatId}`,
            })) as any;
            contact = updatedContact || lidContact;
          }
        }

        if (!contact && !isGroup) {
          const byUsername = await this.findContactByWhatsAppUsername(
            instance,
            filterInbox.id,
            remoteJid,
            isLidOnly,
            body.key.fromMe ? normalizeUsername(body.key.remoteJidUsername) : undefined,
          );
          if (byUsername) {
            this.logger.info(
              `LOGICFY: ${remoteJid} has the WhatsApp username of contact ${byUsername.id} (${byUsername.identifier}): reusing it`,
            );
            contact = byUsername;
          }
        }

        if (contact) {
          this.logger.verbose(`Found contact: ID:${contact.id} - Name:${contact.name}`);
          if (!body.key.fromMe) {
            // Skipped (null) when checked in the last day; a failed lookup is not an
            // answer, so it neither sets nor clears the avatar.
            const picture = (await this.cache.has(pictureCheckedKey)) ? null : await lookUpPicture();
            const pictureKnown = !!picture && !picture.lookupFailed;
            const waProfilePictureFile = picture?.profilePictureUrl?.split('#')[0].split('?')[0].split('/').pop() || '';
            const chatwootProfilePictureFile = contact?.thumbnail?.split('#')[0].split('?')[0].split('/').pop() || '';
            const pictureNeedsUpdate = pictureKnown && waProfilePictureFile !== chatwootProfilePictureFile;
            const nameNeedsUpdate = !contact.name || contact.name === chatId;
            this.logger.verbose(`Picture needs update: ${pictureNeedsUpdate}`);
            this.logger.verbose(`Name needs update: ${nameNeedsUpdate}`);
            if (pictureNeedsUpdate || nameNeedsUpdate) {
              // Cast: the SDK types contacts.update() as void (see the LID reuse above).
              const updatedContact = (await this.updateContact(instance, contact.id, {
                ...(nameNeedsUpdate && { name: nameContact }),
                ...(pictureNeedsUpdate && waProfilePictureFile === '' && { avatar: null }),
                ...(pictureNeedsUpdate && waProfilePictureFile !== '' && { avatar_url: picture?.profilePictureUrl }),
              })) as any;
              if (pictureNeedsUpdate) {
                this.logger.info(
                  `LOGICFY: contact ${contact.id} (${remoteJid}) picture ${waProfilePictureFile ? 'updated' : 'removed'}`,
                );
              }
              // updateContact answers null on failure; keep the contact we found.
              contact = updatedContact || contact;
            }
          }
        } else {
          const picture = await lookUpPicture();
          contact = await this.createContact(
            instance,
            chatId,
            filterInbox.id,
            isGroup,
            nameContact,
            picture.profilePictureUrl || null,
            phoneNumber,
          );
        }

        if (!contact) {
          this.logger.warn(`Contact not created or found`);
          return null;
        }

        // LOGICFY (2026-12-09): the customer's WhatsApp username and name, and the inbox name
        // WhatsApp would show (see utils/whatsappIdentity.ts). Not awaited: it may ask
        // WhatsApp for the username, and the message must not wait for that.
        if (!isGroup) {
          const inboxContact = contact?.payload?.contact ?? contact?.payload ?? contact;
          const ownUsername = body.key.fromMe ? normalizeUsername(body.key.remoteJidUsername) : null;
          void (async () => {
            if (ownUsername) await this.rememberWhatsAppUsername(instance, remoteJid, ownUsername);
            const username =
              ownUsername ||
              (await this.knownWhatsAppUsername(instance, remoteJid, isLidOnly && isPhoneHidden(inboxContact)));
            await this.applyWhatsAppIdentity(instance, inboxContact, {
              username,
              whatsappName: body.key.fromMe ? undefined : body.pushName,
            });
          })().catch((error) => this.logger.warn(`LOGICFY: WhatsApp identity for ${remoteJid} not applied: ${error}`));
        }

        const contactId = contact?.payload?.id || contact?.payload?.contact?.id || contact?.id;
        this.logger.verbose(`Contact ID: ${contactId}`);

        const contactConversations = (await client.contacts.listConversations({
          accountId: this.provider.accountId,
          id: contactId,
        })) as any;

        if (!contactConversations || !contactConversations.payload) {
          this.logger.error(`No conversations found or payload is undefined`);
          return null;
        }

        let inboxConversation = contactConversations.payload.find(
          (conversation) => conversation.inbox_id == filterInbox.id,
        );
        if (inboxConversation) {
          if (this.provider.reopenConversation) {
            this.logger.verbose(
              `Found conversation in reopenConversation mode: ID: ${inboxConversation.id} - Name: ${inboxConversation.meta.sender.name} - Identifier: ${inboxConversation.meta.sender.identifier}`,
            );
            if (inboxConversation && this.provider.conversationPending && inboxConversation.status !== 'open') {
              await client.conversations.toggleStatus({
                accountId: this.provider.accountId,
                conversationId: inboxConversation.id,
                data: {
                  status: 'pending',
                },
              });
            }
          } else {
            inboxConversation = contactConversations.payload.find(
              (conversation) =>
                conversation && conversation.status !== 'resolved' && conversation.inbox_id == filterInbox.id,
            );
            this.logger.verbose(`Found conversation: ${JSON.stringify(inboxConversation)}`);
          }

          if (inboxConversation) {
            this.logger.verbose(`Returning existing conversation ID: ${inboxConversation.id}`);
            this.cache.set(cacheKey, inboxConversation.id, 1800);
            return inboxConversation.id;
          }
        }

        const data = {
          contact_id: contactId.toString(),
          inbox_id: filterInbox.id.toString(),
        };

        if (this.provider.conversationPending) {
          data['status'] = 'pending';
        }

        const conversation = await client.conversations.create({
          accountId: this.provider.accountId,
          data,
        });

        if (!conversation) {
          this.logger.warn(`Conversation not created or found`);
          return null;
        }

        this.logger.verbose(`New conversation created of ${remoteJid} with ID: ${conversation.id}`);
        this.cache.set(cacheKey, conversation.id, 1800);
        return conversation.id;
      } finally {
        await this.cache.delete(lockKey);
        this.logger.verbose(`Block released for: ${lockKey}`);
      }
    } catch (error) {
      this.logger.error(`Error in createConversation: ${error}`);
      return null;
    }
  }

  // LOGICFY: Evolution can only deliver into a `Channel::Api` inbox. Chatwoot refuses an
  // API-created incoming message anywhere else (`Messages::MessageBuilder#message_type`:
  // "Incoming messages are only allowed in Api inboxes", HTTP 422), so binding to any
  // other channel type silently loses every customer message.
  private isApiInbox(candidate: inbox | null | undefined): boolean {
    return candidate?.channel_type === 'Channel::Api';
  }

  // LOGICFY: the API channel's `webhook_url` is the one durable link between an inbox
  // and this instance. Chatwoot posts the inbox's outgoing messages to
  // `<evolution>/chatwoot/webhook/<instanceName>`, and logicfy re-points it on every
  // (re)connect. Names are not durable: the owner of production account 370 renamed
  // the inbox to "logicfy WP Business" while `nameInbox` stayed "logicfy", and once
  // nothing carried the old name every incoming message was dropped after five
  // retries (2026-10-22). Hosts are ignored on purpose — the URL may use the public or
  // the private (`*.railway.internal`) address.
  private inboxTargetsInstance(candidate: inbox | null | undefined, instanceName: string): boolean {
    const url = (candidate as any)?.webhook_url;
    if (typeof url !== 'string' || !url) return false;
    const match = url.match(/\/chatwoot\/webhook\/([^/?#]+)\/?(?:[?#].*)?$/);
    if (!match) return false;
    try {
      return decodeURIComponent(match[1]) === instanceName;
    } catch {
      return match[1] === instanceName;
    }
  }

  // Record the inbox's current name as `nameInbox` so the config stops lying: labels
  // (`addLabelToContact`) and the name fallback below read it, and logicfy's repair
  // command compares against it.
  private async adoptInboxName(instance: InstanceDto, name: string) {
    try {
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      if (!waInstance?.instanceId) return;
      await this.prismaRepository.chatwoot.update({
        where: { instanceId: waInstance.instanceId },
        data: { nameInbox: name },
      });
      if (waInstance.localChatwoot) waInstance.localChatwoot.nameInbox = name;
      if (this.provider) this.provider.nameInbox = name;
      this.logger.log(`nameInbox for ${instance.instanceName} is now "${name}"`);
    } catch (error) {
      this.logger.error(`Could not record the inbox name "${name}" for ${instance.instanceName}: ${error}`);
    }
  }

  public async getInbox(instance: InstanceDto): Promise<inbox | null> {
    const cacheKey = `${instance.instanceName}:getInbox`;
    if (await this.cache.has(cacheKey)) {
      const cached = (await this.cache.get(cacheKey)) as inbox;
      if (this.isApiInbox(cached)) {
        return cached;
      }
      // Resolved by name alone before this check existed (or cached without a
      // channel_type by an older build): forget it and look again.
      this.logger.warn(
        `Cached inbox ${cached?.id} ("${cached?.name}", ${cached?.channel_type ?? 'unknown channel'}) is not an API inbox; re-resolving`,
      );
      await this.cache.delete(cacheKey);
    }

    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const inbox = (await client.inboxes.list({
      accountId: this.provider.accountId,
    })) as any;

    if (!inbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    // Inbox names are neither unique nor stable in Chatwoot: a user can rename ours and
    // can create a website widget with the exact name this instance was given. Match on
    // the name AND the channel type, never the name alone (production account 370,
    // 2026-10-19: a `Channel::WebWidget` inbox named "logicfy" swallowed the instance).
    const nameInbox = this.getClientCwConfig().nameInbox;
    const apiInboxes: inbox[] = inbox.payload.filter((candidate) => this.isApiInbox(candidate));
    const sameName: inbox[] = inbox.payload.filter((candidate) => candidate.name === nameInbox);

    // 1. The inbox whose webhook points at this instance — survives renames.
    const wired = apiInboxes.filter((candidate) => this.inboxTargetsInstance(candidate, instance.instanceName));
    let findByName: inbox | undefined;
    if (wired.length === 1) {
      findByName = wired[0];
      if (findByName.name !== nameInbox) {
        this.logger.warn(
          `Inbox ${findByName.id} is wired to ${instance.instanceName} but is named "${findByName.name}" ` +
            `while nameInbox is "${nameInbox}"; adopting the current name`,
        );
        await this.adoptInboxName(instance, findByName.name);
      }
    } else {
      if (wired.length > 1) {
        this.logger.warn(
          `${wired.length} API inboxes point their webhook at ${instance.instanceName} ` +
            `(${wired.map((candidate) => candidate.id).join(', ')}); falling back to the name "${nameInbox}"`,
        );
      }
      // 2. The name, among API inboxes only.
      findByName = apiInboxes.find((candidate) => candidate.name === nameInbox);
    }

    if (!findByName) {
      if (sameName.length) {
        this.logger.warn(
          `Inbox "${nameInbox}" exists in account ${this.provider.accountId} only as ` +
            sameName.map((candidate) => `${candidate.id} (${candidate.channel_type})`).join(', ') +
            '; Evolution needs a Channel::Api inbox with that name',
        );
      } else {
        this.logger.warn('inbox not found');
      }
      return null;
    }

    this.cache.set(cacheKey, findByName);
    return findByName;
  }

  // LOGICFY: a message the business typed in WhatsApp itself (the phone app, WhatsApp Web or
  // desktop) reaches Chatwoot through this integration, which authenticates with the logicfy
  // AI bot user's token, so Chatwoot showed it as written by the AI. `logicfy_whatsapp_app`
  // lets the Chatwoot UI draw it as a WhatsApp-app message. Display only: logicfy's backend
  // tells a human reply from an AI echo by the WAID source_id, not by this attribute.
  // LOGICFY (2026-12-10): a GIF sent from WhatsApp's GIF keyboard (or a video sent "as GIF").
  // The video can sit inside the disappearing-message or view-once wrappers.
  private isGifMessage(messageBody: any): boolean {
    const message = messageBody?.message;
    if (!message) return false;
    const video =
      message.videoMessage ||
      message.ephemeralMessage?.message?.videoMessage ||
      message.viewOnceMessage?.message?.videoMessage ||
      message.viewOnceMessageV2?.message?.videoMessage ||
      message.documentWithCaptionMessage?.message?.videoMessage;
    return video?.gifPlayback === true;
  }

  private whatsappAppAttributes(typedInWhatsappApp: boolean): { logicfy_whatsapp_app?: true } {
    return typedInWhatsappApp ? { logicfy_whatsapp_app: true } : {};
  }

  public async createMessage(
    instance: InstanceDto,
    conversationId: number,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    privateMessage?: boolean,
    attachments?: {
      content: unknown;
      encoding: string;
      filename: string;
    }[],
    messageBody?: any,
    sourceId?: string,
    quotedMsg?: MessageModel,
    typedInWhatsappApp = false,
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const replyToIds = await this.getReplyToIds(messageBody, instance);

    const sourceReplyId = quotedMsg?.chatwootMessageId || null;

    const linkPreview = await this.logicfyLinkPreview(messageBody);

    const message = await client.messages.create({
      accountId: this.provider.accountId,
      conversationId: conversationId,
      data: {
        content: content,
        message_type: messageType,
        attachments: attachments,
        private: privateMessage || false,
        source_id: sourceId,
        content_attributes: {
          ...replyToIds,
          ...this.getAdReferral(messageBody),
          ...this.whatsappAppAttributes(typedInWhatsappApp),
          ...linkPreview,
          // LOGICFY (2026-12-11): a file that could not be brought into Chatwoot still arrives as
          // a card (name, size) that says to open it on the phone. See logicfyMediaForChatwoot.
          ...(messageBody?.logicfyFileNotBrought
            ? { logicfy_file_not_brought: messageBody.logicfyFileNotBrought }
            : {}),
          // LOGICFY (2026-12-17): contacts, locations, templates, lists… drawn as WhatsApp does.
          ...(messageBody?.logicfyRich ? { logicfy_rich: messageBody.logicfyRich } : {}),
        },
        source_reply_id: sourceReplyId ? sourceReplyId.toString() : null,
      },
    });

    if (!message) {
      this.logger.warn('message not found');
      return null;
    }

    return message;
  }

  public async getOpenConversationByContact(
    instance: InstanceDto,
    inbox: inbox,
    contact: generic_id & contact,
  ): Promise<conversation> {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const conversations = (await client.contacts.listConversations({
      accountId: this.provider.accountId,
      id: contact.id,
    })) as any;

    return (
      conversations.payload.find(
        (conversation) => conversation.inbox_id === inbox.id && conversation.status === 'open',
      ) || undefined
    );
  }

  public async createBotMessage(
    instance: InstanceDto,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    attachments?: {
      content: unknown;
      encoding: string;
      filename: string;
    }[],
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    const contact = await this.findContact(instance, '123456');

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const filterInbox = await this.getInbox(instance);

    if (!filterInbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    const conversation = await this.getOpenConversationByContact(instance, filterInbox, contact);

    if (!conversation) {
      this.logger.warn('conversation not found');
      return;
    }

    const message = await client.messages.create({
      accountId: this.provider.accountId,
      conversationId: conversation.id,
      data: {
        content: content,
        message_type: messageType,
        attachments: attachments,
      },
    });

    if (!message) {
      this.logger.warn('message not found');
      return null;
    }

    return message;
  }

  private async sendData(
    conversationId: number,
    fileStream: Readable,
    fileName: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    content?: string,
    instance?: InstanceDto,
    messageBody?: any,
    sourceId?: string,
    quotedMsg?: MessageModel,
    typedInWhatsappApp = false,
  ) {
    if (sourceId && this.isImportHistoryAvailable()) {
      const messageAlreadySaved = await chatwootImport.getExistingSourceIds([sourceId], conversationId);
      if (messageAlreadySaved) {
        if (messageAlreadySaved.size > 0) {
          this.logger.warn('Message already saved on chatwoot');
          return null;
        }
      }
    }
    const data = new FormData();

    if (content) {
      data.append('content', content);
    }

    data.append('message_type', messageType);

    data.append('attachments[]', fileStream, { filename: fileName });
    // LOGICFY (2026-12-17): a carousel's other pictures, in card order (see logicfyRichPictures).
    for (const extra of messageBody?.logicfyExtraFiles || []) {
      data.append('attachments[]', extra.buffer, { filename: extra.filename, contentType: extra.mimetype });
    }

    const sourceReplyId = quotedMsg?.chatwootMessageId || null;

    const contentAttributes: Record<string, unknown> = {};

    if (messageBody && instance) {
      const replyToIds = await this.getReplyToIds(messageBody, instance);
      const adReferral = this.getAdReferral(messageBody);

      if (replyToIds.in_reply_to || replyToIds.in_reply_to_external_id || adReferral.referral) {
        Object.assign(contentAttributes, replyToIds, adReferral);
      }
    }

    Object.assign(contentAttributes, this.whatsappAppAttributes(typedInWhatsappApp));

    // LOGICFY (owner, 2026-12-10): a WhatsApp GIF is an MP4 with `gifPlayback`. The inbox
    // shows it like WhatsApp does (looping, silent, no play button or length) only when told.
    if (this.isGifMessage(messageBody)) {
      contentAttributes.is_gif = true;
    }

    if (messageBody?.logicfyRich) {
      contentAttributes.logicfy_rich = messageBody.logicfyRich;
    }

    if (Object.keys(contentAttributes).length > 0) {
      data.append('content_attributes', JSON.stringify(contentAttributes));
    }

    if (sourceReplyId) {
      data.append('source_reply_id', sourceReplyId.toString());
    }

    if (sourceId) {
      data.append('source_id', sourceId);
    }

    const target = this.logicfyUploadTarget();
    const config = {
      method: 'post',
      maxBodyLength: Infinity,
      url: `${target.base}/api/v1/accounts/${this.provider.accountId}/conversations/${conversationId}/messages`,
      headers: {
        api_access_token: this.provider.token,
        ...target.headers,
        ...data.getHeaders(),
      },
      data: data,
    };

    try {
      const { data } = await axios.request(config);

      return data;
    } catch (error) {
      this.logger.error(
        `LOGICFY: file upload to Chatwoot failed (${error?.response?.status || error?.code || error?.message}); ` +
          `sending the message with a "file not brought" card instead`,
      );
      // LOGICFY (2026-12-11): the message must not disappear with its file.
      if (!instance || !messageBody || messageBody.logicfyFileNotBrought) return null;
      const info = logicfyMediaInfo(messageBody.message);
      messageBody.logicfyFileNotBrought = this.logicfyFileCard(
        { ...info, fileName: info.fileName || fileName },
        error?.response?.status === 413 ? 'too_large' : 'failed',
      );
      return this.createMessage(
        instance,
        conversationId,
        content || info.fileName || fileName,
        messageType,
        false,
        [],
        messageBody,
        sourceId,
        quotedMsg,
        typedInWhatsappApp,
      );
    }
  }

  // LOGICFY (2026-12-11): uploads go over Railway's private network when this instance's
  // Chatwoot is LOGICFY_CHATWOOT_PUBLIC_URL: the public address passes through Cloudflare, which
  // refuses requests over 100 MB. Chatwoot runs with FORCE_SSL, so the request says it came over
  // https, and keeps the public Host so the links Chatwoot builds stay public.
  private logicfyUploadTarget(): { base: string; headers: Record<string, string> } {
    const trim = (value?: string) => (value || '').trim().replace(/\/+$/, '');
    const current = trim(this.provider.url);
    const publicUrl = trim(process.env.LOGICFY_CHATWOOT_PUBLIC_URL);
    const privateUrl = trim(process.env.LOGICFY_CHATWOOT_PRIVATE_URL);
    if (!publicUrl || !privateUrl || current !== publicUrl) return { base: current, headers: {} };
    try {
      return { base: privateUrl, headers: { Host: new URL(publicUrl).host, 'X-Forwarded-Proto': 'https' } };
    } catch {
      return { base: current, headers: {} };
    }
  }

  private logicfyFileCard(info: { fileName?: string; fileLength?: number; mimetype?: string }, reason: string) {
    return {
      name: info.fileName || null,
      size: info.fileLength || null,
      mimetype: info.mimetype || null,
      reason,
    };
  }

  // LOGICFY (2026-12-11): the file for Chatwoot, or why it is not coming (too large to hold in
  // memory, or the download failed). See src/utils/logicfyMediaSize.ts.
  private async logicfyMediaForChatwoot(waInstance: any, body: any): Promise<{ media?: any; notBrought?: any }> {
    const info = logicfyMediaInfo(body?.message);
    if (info.fileLength > logicfyMediaMaxBytes()) {
      this.logger.warn(
        `LOGICFY: ${body?.key?.id} is ${Math.round(info.fileLength / 1024 / 1024)} MB, over LOGICFY_MEDIA_MAX_MB; not downloaded`,
      );
      return { notBrought: this.logicfyFileCard(info, 'too_large') };
    }
    try {
      const media = await waInstance?.getBase64FromMediaMessage({ message: { ...body } });
      if (media?.base64) return { media };
    } catch (error) {
      this.logger.warn(`LOGICFY: media download for Chatwoot failed for ${body?.key?.id}: ${error?.message}`);
    }
    return { notBrought: this.logicfyFileCard(info, 'failed') };
  }

  public async createBotQr(
    instance: InstanceDto,
    content: string,
    messageType: 'incoming' | 'outgoing' | undefined,
    fileStream?: Readable,
    fileName?: string,
  ) {
    const client = await this.clientCw(instance);

    if (!client) {
      this.logger.warn('client not found');
      return null;
    }

    if (!this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT) {
      this.logger.log('Chatwoot bot contact is disabled');

      return true;
    }

    const contact = await this.findContact(instance, '123456');

    if (!contact) {
      this.logger.warn('contact not found');
      return null;
    }

    const filterInbox = await this.getInbox(instance);

    if (!filterInbox) {
      this.logger.warn('inbox not found');
      return null;
    }

    const conversation = await this.getOpenConversationByContact(instance, filterInbox, contact);

    if (!conversation) {
      this.logger.warn('conversation not found');
      return;
    }

    const data = new FormData();

    if (content) {
      data.append('content', content);
    }

    data.append('message_type', messageType);

    if (fileStream && fileName) {
      data.append('attachments[]', fileStream, { filename: fileName });
    }

    const config = {
      method: 'post',
      maxBodyLength: Infinity,
      url: `${this.provider.url}/api/v1/accounts/${this.provider.accountId}/conversations/${conversation.id}/messages`,
      headers: {
        api_access_token: this.provider.token,
        ...data.getHeaders(),
      },
      data: data,
    };

    try {
      const { data } = await axios.request(config);

      return data;
    } catch (error) {
      this.logger.error(error);
    }
  }

  public async sendAttachment(
    waInstance: any,
    number: string,
    media: any,
    caption?: string,
    options?: Options,
    asSticker = false,
    documentPreview?: DocumentPreview | null,
  ) {
    try {
      const parsedMedia = path.parse(decodeURIComponent(media));
      let mimeType = mimeTypes.lookup(parsedMedia?.ext) || '';
      let fileName = parsedMedia?.name + parsedMedia?.ext;

      if (!mimeType) {
        const parts = media.split('/');
        fileName = decodeURIComponent(parts[parts.length - 1]);

        const response = await axios.get(media, {
          responseType: 'arraybuffer',
        });
        mimeType = response.headers['content-type'];
      }

      let type = 'document';

      switch (mimeType.split('/')[0]) {
        case 'image':
          type = 'image';
          break;
        case 'video':
          type = 'video';
          break;
        case 'audio':
          type = 'audio';
          break;
        default:
          type = 'document';
          break;
      }

      if (type === 'audio') {
        const data: SendAudioDto = {
          number: number,
          audio: media,
          delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
          quoted: options?.quoted,
        };

        sendTelemetry('/message/sendWhatsAppAudio');

        const audioSendStart = Date.now();
        const messageSent = await waInstance?.audioWhatsapp(data, null, true);
        this.logger.info(
          `CHATWOOT SEND: audio sent to ${number} in ${Date.now() - audioSendStart}ms (typing_disabled=${this.configService.get<Chatwoot>('CHATWOOT').DISABLE_TYPING})`,
        );

        return messageSent;
      }

      // LOGICFY (2026-12-01): Chatwoot marks an outgoing WebP with WhatsApp's sticker format
      // (512x512, within the sticker sizes, no text) as `content_attributes.is_sticker`
      // (Chatwoot app/services/logicfy/outgoing_sticker.rb). Send it with the sticker send,
      // not as a photo, so the customer gets a sticker like from the WhatsApp app.
      if (asSticker && type === 'image') {
        const stickerData: SendStickerDto = {
          number: number,
          sticker: media,
          delay: 1200,
          quoted: options?.quoted,
        };

        sendTelemetry('/message/sendSticker');

        const stickerSendStart = Date.now();
        const stickerSent = await waInstance?.mediaSticker(stickerData, null, true);
        this.logger.log(`CHATWOOT SEND: sticker sent to ${number} in ${Date.now() - stickerSendStart}ms`);

        return stickerSent;
      }

      const documentExtensions = ['.gif', '.svg', '.tiff', '.tif', '.dxf', '.dwg'];
      if (type === 'image' && parsedMedia && documentExtensions.includes(parsedMedia?.ext)) {
        type = 'document';
      }

      const data: SendMediaDto = {
        number: number,
        mediatype: type as any,
        fileName: fileName,
        media: media,
        delay: 1200,
        quoted: options?.quoted,
      };

      sendTelemetry('/message/sendMedia');

      if (caption) {
        data.caption = caption;
      }

      // LOGICFY (owner, 2026-12-12): the PDF's first page and page count (utils/documentPreview.ts)
      if (type === 'document' && documentPreview) {
        data.documentPreview = documentPreview;
      }

      const mediaSendStart = Date.now();
      const messageSent = await waInstance?.mediaMessage(data, null, true);
      this.logger.log(
        `CHATWOOT SEND: media (${type}) sent to ${number} in ${Date.now() - mediaSendStart}ms (typing_disabled=${this.configService.get<Chatwoot>('CHATWOOT').DISABLE_TYPING})`,
      );

      return messageSent;
    } catch (error) {
      this.logger.error(error);
      throw error; // Re-throw para que o erro seja tratado pelo caller
    }
  }

  public async onSendMessageError(instance: InstanceDto, conversation: number, error?: any) {
    this.logger.verbose(`onSendMessageError ${JSON.stringify(error)}`);

    const client = await this.clientCw(instance);

    if (!client) {
      return;
    }

    if (error && error?.status === 400 && error?.message[0]?.exists === false) {
      client.messages.create({
        accountId: this.provider.accountId,
        conversationId: conversation,
        data: {
          content: `${i18next.t('cw.message.numbernotinwhatsapp')}`,
          message_type: 'outgoing',
          private: true,
        },
      });

      return;
    }

    // LOGICFY (2026-11-29): a dead line gets its own calm note, other failures keep their
    // reason. The instance may already be gone (Django deletes it on a remote disconnect),
    // in which case its state is unknown and the error text decides.
    const connectionState = this.waMonitor.waInstances[instance.instanceName]?.connectionStatus?.state;
    const note = sendErrorNote(error, connectionState);
    client.messages.create({
      accountId: this.provider.accountId,
      conversationId: conversation,
      data: {
        content: i18next.t(note.key, note.options),
        message_type: 'outgoing',
        private: true,
      },
    });
  }

  // LOGICFY (2026-10-13): "typing…" on the customer's phone for a Chatwoot typing event.
  // Private-note typing never reaches the customer. The presence is sent straight to
  // the Baileys socket (not through sendPresence(), which blocks for `delay` ms): a
  // `composing` that WhatsApp clears on its own after a few seconds unless refreshed,
  // which the AI does before every bubble, and a `paused` for typing_off.
  private async relayTypingPresence(instance: InstanceDto, body: any) {
    try {
      if (body.is_private) return;
      const sender = body.conversation?.meta?.sender;
      const chatId = sender?.identifier || sender?.phone_number?.replace('+', '');
      if (!chatId) return;

      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      const client = waInstance?.client;
      if (!client?.sendPresenceUpdate) return;

      const jid = createJid(chatId);
      if (body.event === 'conversation_typing_on') {
        await client.presenceSubscribe(jid);
        await client.sendPresenceUpdate('composing', jid);
      } else {
        await client.sendPresenceUpdate('paused', jid);
      }
    } catch (error) {
      this.logger.warn(`CHATWOOT WEBHOOK: typing presence failed: ${error?.message || error}`);
    }
  }

  public async receiveWebhook(instance: InstanceDto, body: any) {
    const webhookStart = Date.now();
    const chatwootCreatedAt = body.created_at
      ? typeof body.created_at === 'number'
        ? body.created_at * 1000
        : new Date(body.created_at).getTime()
      : null;
    const webhookLatencyMs = chatwootCreatedAt ? webhookStart - chatwootCreatedAt : null;
    try {
      const client = await this.clientCw(instance);

      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      if (
        this.provider.reopenConversation === false &&
        body.event === 'conversation_status_changed' &&
        body.status === 'resolved' &&
        body.meta?.sender?.identifier
      ) {
        const keyToDelete = `${instance.instanceName}:createConversation-${body.meta.sender.identifier}`;
        this.cache.delete(keyToDelete);
      }

      // LOGICFY (2026-10-13): typing indicators. Chatwoot dispatches
      // conversation_typing_on/off for every agent typing in the dashboard and for
      // logicfy's AI (toggle_typing_status while it generates and between bubbles).
      // The fork's WebhookListener now forwards them to this inbox webhook; relay them
      // as a WhatsApp presence so the customer sees "typing…" on their phone.
      if (body.event === 'conversation_typing_on' || body.event === 'conversation_typing_off') {
        await this.relayTypingPresence(instance, body);
        return { message: 'presence' };
      }

      // LOGICFY (2026-12-06): a teammate reacted to a message in the dashboard (Chatwoot's
      // Logicfy::ReactionSender). Send it from the phone; Chatwoot already shows it.
      if (body.event === 'logicfy_reaction') {
        await this.logicfySendReaction(instance, body);
        return { message: 'reaction' };
      }

      if (
        !body?.conversation ||
        body.private ||
        (body.event === 'message_updated' && !body.content_attributes?.deleted)
      ) {
        return { message: 'bot' };
      }

      const chatId =
        body.conversation.meta.sender?.identifier || body.conversation.meta.sender?.phone_number.replace('+', '');
      // Chatwoot to Whatsapp
      const messageReceived = body.content
        ? body.content
            .replaceAll(/(?<!\*)\*((?!\s)([^\n*]+?)(?<!\s))\*(?!\*)/g, '_$1_') // Substitui * por _
            .replaceAll(/\*{2}((?!\s)([^\n*]+?)(?<!\s))\*{2}/g, '*$1*') // Substitui ** por *
            .replaceAll(/~{2}((?!\s)([^\n*]+?)(?<!\s))~{2}/g, '~$1~') // Substitui ~~ por ~
            .replaceAll(/(?<!`)`((?!\s)([^`*]+?)(?<!\s))`(?!`)/g, '```$1```') // Substitui ` por ```
        : body.content;

      const senderName = body?.conversation?.messages[0]?.sender?.available_name || body?.sender?.name;
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      instance.instanceId = waInstance.instanceId;

      if (body.event === 'message_updated' && body.content_attributes?.deleted) {
        const message = await this.prismaRepository.message.findFirst({
          where: {
            chatwootMessageId: body.id,
            instanceId: instance.instanceId,
          },
        });

        if (message) {
          const key = message.key as WAMessageKey;

          // LOGICFY (owner, 2026-12-10): like WhatsApp, only our own message can be deleted for
          // everyone, and only when the teammate chose "Delete for everyone". "Delete for me"
          // (`logicfy_deleted_for_me`) and a customer's message stay on WhatsApp; the customer
          // keeps their copy.
          const forMe = !!body.content_attributes?.logicfy_deleted_for_me;
          if (!forMe && key?.fromMe) {
            await waInstance?.client.sendMessage(key.remoteJid, { delete: key });
          } else {
            this.logger.info(
              `[CW.DELETE] ${forMe ? 'deleted for me' : "a customer's message"} — left on WhatsApp (${key?.id})`,
            );
          }

          await this.prismaRepository.message.deleteMany({
            where: {
              instanceId: instance.instanceId,
              chatwootMessageId: body.id,
            },
          });
        }
        return { message: 'bot' };
      }

      const cwBotContact = this.configService.get<Chatwoot>('CHATWOOT').BOT_CONTACT;

      if (chatId === '123456' && body.message_type === 'outgoing') {
        const command = messageReceived.replace('/', '');

        if (cwBotContact && (command.includes('init') || command.includes('iniciar'))) {
          const state = waInstance?.connectionStatus?.state;

          if (state !== 'open') {
            const number = command.split(':')[1];
            await waInstance.connectToWhatsapp(number);
          } else {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.alreadyConnected', {
                inboxName: body.inbox.name,
              }),
              'incoming',
            );
          }
        }

        if (command === 'clearcache') {
          waInstance.clearCacheChatwoot();
          await this.createBotMessage(
            instance,
            i18next.t('cw.inbox.clearCache', {
              inboxName: body.inbox.name,
            }),
            'incoming',
          );
        }

        if (command === 'status') {
          const state = waInstance?.connectionStatus?.state;

          if (!state) {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.notFound', {
                inboxName: body.inbox.name,
              }),
              'incoming',
            );
          }

          if (state) {
            await this.createBotMessage(
              instance,
              i18next.t('cw.inbox.status', {
                inboxName: body.inbox.name,
                state: state,
              }),
              'incoming',
            );
          }
        }

        if (cwBotContact && (command === 'disconnect' || command === 'desconectar')) {
          const msgLogout = i18next.t('cw.inbox.disconnect', {
            inboxName: body.inbox.name,
          });

          await this.createBotMessage(instance, msgLogout, 'incoming');

          await waInstance?.client?.logout('Log out instance: ' + instance.instanceName);
          await waInstance?.client?.ws?.close();
        }
      }

      if (body.message_type === 'outgoing' && body?.conversation?.messages?.length && chatId !== '123456') {
        // Echo check: skip only when THIS outgoing message originated on WhatsApp
        // (Evolution stamps source_id "WAID:<key.id>" on messages it relays into
        // Chatwoot). The upstream code read conversation.messages[0].source_id —
        // but that slot holds the conversation's LATEST message at webhook-dispatch
        // time, not necessarily this one. Chatwoot dispatches webhooks ~2s after
        // message creation, so a customer message landing in that window put its
        // own WAID source_id in messages[0] and this branch silently dropped a
        // genuine agent/AI send (production 2026-09-03, conversation 67).
        const ownSourceId = body.source_id ?? body?.conversation?.messages?.find((m) => m?.id === body.id)?.source_id;
        if (ownSourceId?.substring(0, 5) === 'WAID:') {
          return { message: 'bot' };
        }

        if (!waInstance && body.conversation?.id) {
          this.onSendMessageError(instance, body.conversation?.id, 'Instance not found');
          return { message: 'bot' };
        }

        this.logger.info(
          `CHATWOOT WEBHOOK: outgoing message received for ${chatId} (msg=${body.id}, inbox=${body.inbox?.id}, conversation=${body.conversation?.id}), elapsed_since_webhook=${Date.now() - webhookStart}ms, webhook_latency_ms=${webhookLatencyMs ?? 'unknown'}`,
        );

        let formatText: string;
        if (senderName === null || senderName === undefined) {
          formatText = messageReceived;
        } else {
          const formattedDelimiter = this.provider.signDelimiter
            ? this.provider.signDelimiter.replaceAll('\\n', '\n')
            : '\n';
          const textToConcat = this.provider.signMsg ? [`*${senderName}:*`] : [];
          textToConcat.push(messageReceived);

          formatText = textToConcat.join(formattedDelimiter);
        }

        // The webhook describes ONE message (`body`), but `body.conversation.messages`
        // holds only the conversation's LATEST message at dispatch time — Chatwoot's
        // Conversations::EventDataPresenter#webhook_push_messages is literally
        // `[messages.chat.last]`. Chatwoot dispatches a few seconds after creation, so a
        // second message sent inside that window replaces this one in the array. An
        // attachment-only send then took the *text* branch with an empty body, threw
        // "Text is required", and the image never left WhatsApp while the private-note
        // error appeared in the UI (production conversation 133, 2026-09-04). The same
        // stale-array trap already had to be patched out of the echo check above.
        //
        // `Message#webhook_data` puts this message's own attachments at the top level,
        // so the triggering message can always be reconstructed from the payload itself.
        const triggeringMessage = body?.conversation?.messages?.find((m) => m?.id === body.id) ?? {
          id: body.id,
          attachments: body.attachments,
        };

        // A webhook is one message; the loop is kept only so the body below is untouched.
        // LOGICFY (2026-12-07): one chat's messages leave in the order they were written.
        // logicfy sends several files as one message each; sent side by side, a big video
        // reached WhatsApp after the photos written after it. See inChatSendOrder.
        await this.inChatSendOrder(`${instance.instanceName}:${chatId}`, async () => {
          for (const message of [triggeringMessage]) {
            if (message.attachments && message.attachments.length > 0) {
              for (const attachment of message.attachments) {
                if (!messageReceived) {
                  formatText = null;
                }

                const options: Options = {
                  quoted: await this.getQuotedMessage(body, instance),
                };

                const attachmentSendStart = Date.now();
                await this.waitForAttachment(attachment.data_url);
                const messageSent = await this.sendAttachment(
                  waInstance,
                  chatId,
                  attachment.data_url,
                  formatText,
                  options,
                  // LOGICFY: a sticker is one attachment with no text (see sendAttachment)
                  body?.content_attributes?.is_sticker === true && message.attachments.length === 1,
                  // LOGICFY (owner, 2026-12-12): logicfy sends each file as its own message, so a
                  // message's PDF preview belongs to its one attachment.
                  message.attachments.length === 1
                    ? await documentPreviewFromAttributes(body?.content_attributes)
                    : null,
                );
                this.logger.info(
                  `CHATWOOT SEND: attachment sent to ${chatId} in ${Date.now() - attachmentSendStart}ms (msg=${body.id})`,
                );
                if (!messageSent && body.conversation?.id) {
                  this.onSendMessageError(instance, body.conversation?.id);
                }

                await this.updateChatwootMessageId(
                  {
                    ...messageSent,
                  },
                  {
                    messageId: body.id,
                    inboxId: body.inbox?.id,
                    conversationId: body.conversation?.id,
                    contactInboxSourceId: body.conversation?.contact_inbox?.source_id,
                  },
                  instance,
                );
              }
            } else {
              if (!formatText || formatText.trim().length === 0) {
                // Nothing to send and nothing to attach. Sending anyway makes
                // textMessage() throw "Text is required", which surfaces to the human as
                // "🚨 The message could not be sent" — an alarming note about a message
                // that never had any content. Log it and move on instead.
                this.logger.warn(
                  `CHATWOOT WEBHOOK: outgoing message ${body.id} has neither text nor attachments — nothing to send`,
                );
                continue;
              }

              const data: SendTextDto = {
                number: chatId,
                text: formatText,
                delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
                quoted: await this.getQuotedMessage(body, instance),
              };

              sendTelemetry('/message/sendText');

              let messageSent: any;
              try {
                const textSendStart = Date.now();
                messageSent = await waInstance?.textMessage(data, true);
                this.logger.info(
                  `CHATWOOT SEND: text sent to ${chatId} in ${Date.now() - textSendStart}ms (msg=${body.id}, delay=${data.delay ?? 0}, typing_disabled=${this.configService.get<Chatwoot>('CHATWOOT').DISABLE_TYPING})`,
                );
                if (!messageSent) {
                  throw new Error('Message not sent');
                }

                if (Long.isLong(messageSent?.messageTimestamp)) {
                  messageSent.messageTimestamp = messageSent.messageTimestamp?.toNumber();
                }

                await this.updateChatwootMessageId(
                  {
                    ...messageSent,
                  },
                  {
                    messageId: body.id,
                    inboxId: body.inbox?.id,
                    conversationId: body.conversation?.id,
                    contactInboxSourceId: body.conversation?.contact_inbox?.source_id,
                  },
                  instance,
                );
              } catch (error) {
                if (!messageSent && body.conversation?.id) {
                  this.onSendMessageError(instance, body.conversation?.id, error);
                }
                throw error;
              }
            }
          }
        });

        const chatwootRead = this.configService.get<Chatwoot>('CHATWOOT').MESSAGE_READ;
        if (chatwootRead) {
          const lastMessage = await this.prismaRepository.message.findFirst({
            where: {
              key: {
                path: ['fromMe'],
                equals: false,
              },
              instanceId: instance.instanceId,
            },
          });
          if (lastMessage && !lastMessage.chatwootIsRead) {
            const key = lastMessage.key as WAMessageKey;

            waInstance?.markMessageAsRead({
              readMessages: [
                {
                  id: key.id,
                  fromMe: key.fromMe,
                  remoteJid: key.remoteJid,
                },
              ],
            });
            const updateMessage = {
              chatwootMessageId: lastMessage.chatwootMessageId,
              chatwootConversationId: lastMessage.chatwootConversationId,
              chatwootInboxId: lastMessage.chatwootInboxId,
              chatwootContactInboxSourceId: lastMessage.chatwootContactInboxSourceId,
              chatwootIsRead: true,
            };

            await this.prismaRepository.message.updateMany({
              where: {
                instanceId: instance.instanceId,
                key: {
                  path: ['id'],
                  equals: key.id,
                },
              },
              data: updateMessage,
            });
          }
        }
      }

      if (body.message_type === 'template' && body.event === 'message_created') {
        if (!body.content || body.content.trim().length === 0) {
          return { message: 'bot' };
        }

        const data: SendTextDto = {
          number: chatId,
          text: body.content.replace(/\\\r\n|\\\n|\n/g, '\n'),
          delay: Math.floor(Math.random() * (2000 - 500 + 1)) + 500,
        };

        sendTelemetry('/message/sendText');

        // `true` = isIntegration, and it is not optional. Without it
        // sendMessageWithTyping() takes the `!isIntegration` branch and pushes the
        // message it just sent BACK into Chatwoot via eventWhatsapp(SEND_MESSAGE) — so
        // an account-level auto-resolve farewell (Chatwoot's MessageTemplates::Template::
        // AutoResolve, message_type "template") appeared twice in the UI: once as the
        // original bot bubble, once as an outgoing bubble authored by the Evolution bot
        // user, while WhatsApp correctly received one. Worse, that second bubble carries
        // a "WAID:" source_id, which is exactly the signature logicfy's webhook uses to
        // recognise a message typed by a human on the phone — so every farewell also put
        // the conversation into standby and injected a fake [HUMAN AGENT] turn into the
        // AI session (production account 370, 2026-09-04). The outgoing branch above has
        // always passed `true`; this branch never did.
        const messageSent = await waInstance?.textMessage(data, true);

        // Link the WhatsApp id to the Chatwoot message, as the outgoing branch does, so
        // a later delete or quoted reply can still resolve this message.
        if (messageSent) {
          if (Long.isLong(messageSent?.messageTimestamp)) {
            messageSent.messageTimestamp = messageSent.messageTimestamp?.toNumber();
          }
          await this.updateChatwootMessageId(
            { ...messageSent },
            {
              messageId: body.id,
              inboxId: body.inbox?.id,
              conversationId: body.conversation?.id,
              contactInboxSourceId: body.conversation?.contact_inbox?.source_id,
            },
            instance,
          );
        }
      }

      return { message: 'bot' };
    } catch (error) {
      this.logger.error(error);

      return { message: 'bot' };
    }
  }

  private async updateChatwootMessageId(
    message: MessageModel,
    chatwootMessageIds: ChatwootMessage,
    instance: InstanceDto,
  ) {
    const key = message.key as WAMessageKey;

    if (!chatwootMessageIds.messageId || !key?.id) {
      return;
    }

    // Use raw SQL to avoid JSON path issues
    const result = await this.prismaRepository.$executeRaw`
      UPDATE "Message" 
      SET 
        "chatwootMessageId" = ${chatwootMessageIds.messageId},
        "chatwootConversationId" = ${chatwootMessageIds.conversationId},
        "chatwootInboxId" = ${chatwootMessageIds.inboxId},
        "chatwootContactInboxSourceId" = ${chatwootMessageIds.contactInboxSourceId},
        "chatwootIsRead" = ${chatwootMessageIds.isRead || false}
      WHERE "instanceId" = ${instance.instanceId} 
      AND "key"->>'id' = ${key.id}
    `;

    this.logger.verbose(`Update result: ${result} rows affected`);

    if (this.isImportHistoryAvailable()) {
      try {
        await chatwootImport.updateMessageSourceID(chatwootMessageIds.messageId, key.id);
      } catch (error) {
        this.logger.error(`Error updating Chatwoot message source ID: ${error}`);
      }
    }
  }

  private async getMessageByKeyId(instance: InstanceDto, keyId: string): Promise<MessageModel> {
    // Use raw SQL query to avoid JSON path issues with Prisma
    const messages = await this.prismaRepository.$queryRaw`
      SELECT * FROM "Message" 
      WHERE "instanceId" = ${instance.instanceId} 
      AND "key"->>'id' = ${keyId}
      LIMIT 1
    `;

    return (messages as MessageModel[])[0] || null;
  }

  private async getReplyToIds(
    msg: any,
    instance: InstanceDto,
  ): Promise<{ in_reply_to: string; in_reply_to_external_id: string }> {
    let inReplyTo = null;
    let inReplyToExternalId = null;

    if (msg) {
      inReplyToExternalId = msg.message?.extendedTextMessage?.contextInfo?.stanzaId ?? msg.contextInfo?.stanzaId;
      if (inReplyToExternalId) {
        const message = await this.getMessageByKeyId(instance, inReplyToExternalId);
        if (message?.chatwootMessageId) {
          inReplyTo = message.chatwootMessageId;
        }
      }
    }

    return {
      in_reply_to: inReplyTo,
      in_reply_to_external_id: inReplyToExternalId,
    };
  }

  private async getQuotedMessage(msg: any, instance: InstanceDto): Promise<Quoted> {
    if (msg?.content_attributes?.in_reply_to) {
      const message = await this.prismaRepository.message.findFirst({
        where: {
          chatwootMessageId: msg?.content_attributes?.in_reply_to,
          instanceId: instance.instanceId,
        },
      });

      const key = message?.key as WAMessageKey;
      const messageContent = message?.message as WAMessageContent;

      if (messageContent && key?.id) {
        return {
          key: key,
          message: messageContent,
        };
      }
    }

    return null;
  }

  private isMediaMessage(message: any) {
    const media = [
      'imageMessage',
      'documentMessage',
      'documentWithCaptionMessage',
      'audioMessage',
      'videoMessage',
      'stickerMessage',
      'viewOnceMessageV2',
    ];

    const messageKeys = Object.keys(message);

    const result = messageKeys.some((key) => media.includes(key));

    return result;
  }

  private whatsappToChatwootMarkdown(text: string) {
    return text
      .replace(/\*((?!\s)([^\n*]+?)(?<!\s))\*/g, '**$1**')
      .replace(/_((?!\s)([^\n_]+?)(?<!\s))_/g, '*$1*')
      .replace(/~((?!\s)([^\n~]+?)(?<!\s))~/g, '~~$1~~');
  }

  private isInteractiveButtonMessage(messageType: string, message: any) {
    return messageType === 'interactiveMessage' && message.interactiveMessage?.nativeFlowMessage?.buttons?.length > 0;
  }

  // LOGICFY (owner, 2026-12-11): WhatsApp's link preview card. The sender's phone builds it
  // (title, description, picture) and it travels inside the message (extendedTextMessage), so
  // Facebook or Instagram never have to be visited — they block automated visits. The picture:
  // the sharp one WhatsApp uploads separately (thumbnailDirectPath, media type 'thumbnail-link')
  // when there is one, else the small one inside the message (jpegThumbnail); made at most
  // LINK_PREVIEW_WIDTH wide and kept as a data URL (no storage to manage), dropped above
  // LINK_PREVIEW_MAX_BYTES. Chatwoot draws it from content_attributes.logicfy_link_preview.
  private static readonly LINK_PREVIEW_WIDTH = 480;
  private static readonly LINK_PREVIEW_MAX_BYTES = 60_000;

  // LOGICFY (2026-12-17): the pictures of a carousel's cards (or of one product), downloaded like a
  // photo, one per card (null when it has none, is a video, or will not download). Videos are not
  // brought: a card shows its title, price and buttons without them.
  private static readonly RICH_PICTURE_MAX_BYTES = 5 * 1024 * 1024;

  private async logicfyRichPictures(
    waInstance: any,
    body: any,
    richResult: { cardMedia: ({ kind: 'image' | 'video'; node: any } | null)[] },
  ): Promise<({ buffer: Buffer; mimetype: string; filename: string } | null)[]> {
    const pictures: ({ buffer: Buffer; mimetype: string; filename: string } | null)[] = [];
    for (const [index, media] of richResult.cardMedia.entries()) {
      if (!media || media.kind !== 'image') {
        pictures.push(null);
        continue;
      }
      try {
        const got = await waInstance?.getBase64FromMediaMessage({
          message: { key: body.key, message: { imageMessage: media.node } },
        });
        const buffer = got?.base64 ? Buffer.from(got.base64, 'base64') : null;
        if (!buffer || buffer.length > ChatwootService.RICH_PICTURE_MAX_BYTES) {
          pictures.push(null);
          continue;
        }
        const mimetype = got.mimetype || 'image/jpeg';
        pictures.push({ buffer, mimetype, filename: `card-${index + 1}.${mimeTypes.extension(mimetype) || 'jpg'}` });
      } catch (error) {
        this.logger.warn(`LOGICFY: card picture ${index + 1} not brought: ${error?.message || error}`);
        pictures.push(null);
      }
    }
    return pictures;
  }

  private async logicfyLinkPreview(messageBody: any): Promise<{ logicfy_link_preview?: Record<string, unknown> }> {
    const ext = messageBody?.message?.extendedTextMessage;
    if (!ext) return {};
    const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
    const url = text(ext.matchedText, 2000) || text(ext.canonicalUrl, 2000);
    const title = text(ext.title, 300);
    const description = text(ext.description, 500);
    if (!url || !/^https?:\/\//i.test(url) || (!title && !description && !ext.jpegThumbnail)) return {};

    const preview: Record<string, unknown> = { url };
    if (title) preview.title = title;
    if (description) preview.description = description;
    // previewType VIDEO (1): WhatsApp draws a play button on the picture (reels, videos).
    if (ext.previewType === 1) preview.video = true;

    try {
      const image = await this.logicfyLinkPreviewImage(ext);
      if (image) Object.assign(preview, image);
    } catch (error) {
      this.logger.verbose(`LOGICFY: link preview picture skipped: ${error?.message}`);
    }
    return { logicfy_link_preview: preview };
  }

  // Bytes as they reach this service: a Buffer/Uint8Array, a base64 string, or a serialized
  // Uint8Array ({ "0": 255, "1": 216, … }) once the message went through JSON.
  private static logicfyBytes(value: any): Buffer | null {
    if (!value) return null;
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (typeof value === 'string') return Buffer.from(value, 'base64');
    if (typeof value === 'object') {
      const bytes = Object.values(value).filter((byte) => typeof byte === 'number') as number[];
      return bytes.length ? Buffer.from(bytes) : null;
    }
    return null;
  }

  private async logicfyLinkPreviewImage(ext: any) {
    let source: Buffer | null = null;
    const mediaKey = ChatwootService.logicfyBytes(ext.mediaKey);
    if (ext.thumbnailDirectPath && mediaKey?.length) {
      try {
        const stream = await downloadContentFromMessage(
          {
            directPath: ext.thumbnailDirectPath,
            mediaKey,
            url: `https://mmg.whatsapp.net${ext.thumbnailDirectPath}`,
          },
          'thumbnail-link',
        );
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk as Buffer);
        source = Buffer.concat(chunks);
      } catch (error) {
        this.logger.verbose(`LOGICFY: sharp link preview picture not downloaded: ${error?.message}`);
      }
    }
    if (!source?.length) source = ChatwootService.logicfyBytes(ext.jpegThumbnail);
    if (!source?.length) return null;

    const { data, info } = await sharp(source)
      .rotate()
      .resize({ width: ChatwootService.LINK_PREVIEW_WIDTH, withoutEnlargement: true })
      .jpeg({ quality: 72, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    if (data.length > ChatwootService.LINK_PREVIEW_MAX_BYTES) return null;
    return {
      image: `data:image/jpeg;base64,${data.toString('base64')}`,
      image_width: info.width,
      image_height: info.height,
    };
  }

  // LOGICFY: the click-to-WhatsApp ad context of an incoming message, shaped like the Cloud API
  // `referral` object so the logicfy backend reads one format for every WhatsApp provider.
  // Only explicit fields: `thumbnail` and `ctwaPayload` are bytes and do not belong in Chatwoot.
  private getAdReferral(messageBody: any): { referral?: Record<string, unknown> } {
    if (!messageBody || messageBody.key?.fromMe) return {};

    const contextInfo = messageBody.contextInfo || messageBody.message?.extendedTextMessage?.contextInfo;
    const ad = contextInfo?.externalAdReply;
    // A link preview can carry externalAdReply too; an ad has an ad id or a click id.
    if (!ad || !(ad.ctwaClid || ad.sourceId || contextInfo?.conversionSource)) return {};

    const referral = {
      source_url: ad.sourceUrl,
      source_id: ad.sourceId,
      source_type: ad.sourceType,
      headline: ad.title,
      body: ad.body,
      thumbnail_url: ad.thumbnailUrl,
      ctwa_clid: ad.ctwaClid,
      conversion_source: contextInfo?.conversionSource,
      entry_point_conversion_source: contextInfo?.entryPointConversionSource,
      provider: 'evolution',
    };
    return {
      referral: Object.fromEntries(
        Object.entries(referral).filter(([, value]) => value !== undefined && value !== null && value !== ''),
      ),
    };
  }

  private getAdsMessage(msg: any) {
    interface AdsMessage {
      title: string;
      body: string;
      thumbnailUrl: string;
      sourceUrl: string;
    }

    const adsMessage: AdsMessage | undefined = {
      title: msg.extendedTextMessage?.contextInfo?.externalAdReply?.title || msg.contextInfo?.externalAdReply?.title,
      body: msg.extendedTextMessage?.contextInfo?.externalAdReply?.body || msg.contextInfo?.externalAdReply?.body,
      thumbnailUrl:
        msg.extendedTextMessage?.contextInfo?.externalAdReply?.thumbnailUrl ||
        msg.contextInfo?.externalAdReply?.thumbnailUrl,
      sourceUrl:
        msg.extendedTextMessage?.contextInfo?.externalAdReply?.sourceUrl || msg.contextInfo?.externalAdReply?.sourceUrl,
    };

    return adsMessage;
  }

  // LOGICFY (2026-12-06): WhatsApp reactions. Chatwoot keeps them on the message they react to
  // (content_attributes.logicfy_reactions); one per side, an empty emoji removes it.
  private async logicfyStoredMessage(instanceId: string, chatwootMessageId?: number, waMessageId?: string) {
    if (chatwootMessageId) {
      const byChatwootId = await this.prismaRepository.message.findFirst({ where: { instanceId, chatwootMessageId } });
      if (byChatwootId) return byChatwootId;
    }
    if (!waMessageId) return null;

    return this.prismaRepository.message.findFirst({
      where: { instanceId, key: { path: ['id'], equals: waMessageId } },
    });
  }

  // A reaction made on WhatsApp: the customer's, or one from the business phone (fromMe).
  // LOGICFY (owner, 2026-12-11): in a group each member's reaction is kept on its own, so it
  // carries who reacted (`member`); without it every member's reaction replaced the last one
  // and showed the group as the one who reacted.
  private async logicfyRecordReaction(instance: InstanceDto, body: any, reaction: any) {
    const instanceId = this.waMonitor.waInstances[instance.instanceName]?.instanceId;
    const target = await this.prismaRepository.message.findFirst({
      where: { instanceId, key: { path: ['id'], equals: reaction?.key?.id }, chatwootMessageId: { not: null } },
    });
    if (!target?.chatwootMessageId || !target?.chatwootConversationId) {
      this.logger.info(`[reaction] the reacted message is not in the inbox; dropped`);
      return;
    }

    try {
      await chatwootRequest(this.getClientCwConfig(), {
        method: 'POST',
        url: `/api/v1/accounts/${this.provider.accountId}/conversations/${target.chatwootConversationId}/messages/${target.chatwootMessageId}/logicfy_reaction`,
        body: {
          emoji: reaction?.text || '',
          side: body?.key?.fromMe ? 'business' : 'contact',
          record_only: true,
          ...(await this.logicfyReactionMember(instance, body)),
        },
      });
    } catch (error) {
      this.logger.error(`[reaction] could not record it: ${error?.message || error}`);
    }
  }

  // { member: { id, name, phone, username } } for a group member's reaction, else {}.
  private async logicfyReactionMember(instance: InstanceDto, body: any) {
    const key = body?.key || {};
    if (key.fromMe || !String(key.remoteJid || '').endsWith('@g.us') || !key.participant) return {};
    try {
      const { participant, phone, username, name } = await this.groupSenderInfo(instance, body);
      return { member: { id: participant, name, phone, username } };
    } catch (error) {
      this.logger.verbose(`LOGICFY: reaction member lookup failed: ${error?.message}`);
      return { member: { id: key.participant } };
    }
  }

  // A teammate's reaction from the dashboard. body: { id, source_id ('WAID:<id>'), emoji }.
  private async logicfySendReaction(instance: InstanceDto, body: any) {
    const waInstance = this.waMonitor.waInstances[instance.instanceName];
    if (!waInstance?.client) return;

    const sourceId = typeof body?.source_id === 'string' ? body.source_id : '';
    const waMessageId = sourceId.startsWith('WAID:') ? sourceId.slice(5) : sourceId;
    const stored = await this.logicfyStoredMessage(waInstance.instanceId, body?.id, waMessageId || undefined);
    const key = stored?.key as WAMessageKey | undefined;
    if (!key?.remoteJid || !key?.id) {
      this.logger.warn(`[reaction] message ${body?.id} not found on this line; not sent`);
      return;
    }

    // LOGICFY (owner, 2026-12-09): react with the bare key (chat, fromMe, id, and the
    // participant only in a group). The stored key also carries remoteJidAlt, remoteJidLid,
    // addressingMode and an empty participant; with them the reaction reached the customer, but
    // the business's own phone / WhatsApp Web did not show it on the customer's message.
    // Tested on staging: the bare key (with the LID or the phone JID) shows on both phones.
    const reactKey: WAMessageKey = { remoteJid: key.remoteJid, fromMe: !!key.fromMe, id: key.id };
    if (key.participant) reactKey.participant = key.participant;

    try {
      await waInstance.client.sendMessage(key.remoteJid, { react: { text: body?.emoji || '', key: reactKey } });
    } catch (error) {
      this.logger.error(`[reaction] could not send it: ${error?.message || error}`);
    }
  }

  private getReactionMessage(msg: any) {
    interface ReactionMessage {
      key: {
        id: string;
        fromMe: boolean;
        remoteJid: string;
        participant?: string;
      };
      text: string;
    }
    const reactionMessage: ReactionMessage | undefined = msg?.reactionMessage;

    return reactionMessage;
  }

  private getTypeMessage(msg: any) {
    const types = {
      conversation: msg.conversation,
      imageMessage: msg.imageMessage?.caption,
      videoMessage: msg.videoMessage?.caption,
      extendedTextMessage: msg.extendedTextMessage?.text,
      messageContextInfo: msg.messageContextInfo?.stanzaId,
      stickerMessage: undefined,
      documentMessage: msg.documentMessage?.caption,
      documentWithCaptionMessage: msg.documentWithCaptionMessage?.message?.documentMessage?.caption,
      audioMessage: msg.audioMessage ? (msg.audioMessage.caption ?? '') : undefined,
      contactMessage: msg.contactMessage?.vcard,
      contactsArrayMessage: msg.contactsArrayMessage,
      locationMessage: msg.locationMessage,
      liveLocationMessage: msg.liveLocationMessage,
      // LOGICFY (2026-12-17): an answer picked from buttons or a list is the text picked, as
      // WhatsApp shows it (these were dropped, or read "*List Response:* _Title_: …").
      buttonsResponseMessage: pickedReplyText({ buttonsResponseMessage: msg.buttonsResponseMessage }) || undefined,
      templateButtonReplyMessage:
        pickedReplyText({ templateButtonReplyMessage: msg.templateButtonReplyMessage }) || undefined,
      interactiveResponseMessage:
        pickedReplyText({ interactiveResponseMessage: msg.interactiveResponseMessage }) || undefined,
      listMessage: msg.listMessage,
      listResponseMessage: msg.listResponseMessage,
      viewOnceMessageV2:
        msg?.message?.viewOnceMessageV2?.message?.imageMessage?.url ||
        msg?.message?.viewOnceMessageV2?.message?.videoMessage?.url ||
        msg?.message?.viewOnceMessageV2?.message?.audioMessage?.url,
    };

    return types;
  }

  private getMessageContent(types: any) {
    const typeKey = Object.keys(types).find((key) => types[key] !== undefined);

    let result = typeKey ? types[typeKey] : undefined;

    // Remove externalAdReplyBody| in Chatwoot (Already Have)
    if (result && typeof result === 'string' && result.includes('externalAdReplyBody|')) {
      result = result.split('externalAdReplyBody|').filter(Boolean).join('');
    }

    if (typeKey === 'locationMessage' || typeKey === 'liveLocationMessage') {
      const latitude = result.degreesLatitude;
      const longitude = result.degreesLongitude;

      const locationName = result?.name;
      const locationAddress = result?.address;

      const formattedLocation =
        `*${i18next.t('cw.locationMessage.location')}:*\n\n` +
        `_${i18next.t('cw.locationMessage.latitude')}:_ ${latitude} \n` +
        `_${i18next.t('cw.locationMessage.longitude')}:_ ${longitude} \n` +
        (locationName ? `_${i18next.t('cw.locationMessage.locationName')}:_ ${locationName}\n` : '') +
        (locationAddress ? `_${i18next.t('cw.locationMessage.locationAddress')}:_ ${locationAddress} \n` : '') +
        `_${i18next.t('cw.locationMessage.locationUrl')}:_ ` +
        `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`;

      return formattedLocation;
    }

    if (typeKey === 'contactMessage') {
      const vCardData = result.split('\n');
      const contactInfo = {};

      vCardData.forEach((line) => {
        const [key, value] = line.split(':');
        if (key && value) {
          contactInfo[key] = value;
        }
      });

      let formattedContact =
        `*${i18next.t('cw.contactMessage.contact')}:*\n\n` +
        `_${i18next.t('cw.contactMessage.name')}:_ ${contactInfo['FN']}`;

      let numberCount = 1;
      Object.keys(contactInfo).forEach((key) => {
        if (key.startsWith('item') && key.includes('TEL')) {
          const phoneNumber = contactInfo[key];
          formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
          numberCount++;
        } else if (key.includes('TEL')) {
          const phoneNumber = contactInfo[key];
          formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
          numberCount++;
        }
      });

      return formattedContact;
    }

    if (typeKey === 'contactsArrayMessage') {
      const formattedContacts = result.contacts.map((contact) => {
        const vCardData = contact.vcard.split('\n');
        const contactInfo = {};

        vCardData.forEach((line) => {
          const [key, value] = line.split(':');
          if (key && value) {
            contactInfo[key] = value;
          }
        });

        let formattedContact = `*${i18next.t('cw.contactMessage.contact')}:*\n\n_${i18next.t(
          'cw.contactMessage.name',
        )}:_ ${contact.displayName}`;

        let numberCount = 1;
        Object.keys(contactInfo).forEach((key) => {
          if (key.startsWith('item') && key.includes('TEL')) {
            const phoneNumber = contactInfo[key];
            formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
            numberCount++;
          } else if (key.includes('TEL')) {
            const phoneNumber = contactInfo[key];
            formattedContact += `\n_${i18next.t('cw.contactMessage.number')} (${numberCount}):_ ${phoneNumber}`;
            numberCount++;
          }
        });

        return formattedContact;
      });

      const formattedContactsArray = formattedContacts.join('\n\n');

      return formattedContactsArray;
    }

    if (typeKey === 'listMessage') {
      const listTitle = result?.title || 'Unknown';
      const listDescription = result?.description || 'Unknown';
      const listFooter = result?.footerText || 'Unknown';

      let formattedList =
        '*List Menu:*\n\n' +
        '_Title_: ' +
        listTitle +
        '\n' +
        '_Description_: ' +
        listDescription +
        '\n' +
        '_Footer_: ' +
        listFooter;

      if (result.sections && result.sections.length > 0) {
        result.sections.forEach((section, sectionIndex) => {
          formattedList += '\n\n*Section ' + (sectionIndex + 1) + ':* ' + section.title || 'Unknown\n';

          if (section.rows && section.rows.length > 0) {
            section.rows.forEach((row, rowIndex) => {
              formattedList += '\n*Line ' + (rowIndex + 1) + ':*\n';
              formattedList += '_▪️ Title:_ ' + (row.title || 'Unknown') + '\n';
              formattedList += '_▪️ Description:_ ' + (row.description || 'Unknown') + '\n';
              formattedList += '_▪️ ID:_ ' + (row.rowId || 'Unknown') + '\n';
            });
          } else {
            formattedList += '\nNo lines found in this section.\n';
          }
        });
      } else {
        formattedList += '\nNo sections found.\n';
      }

      return formattedList;
    }

    if (typeKey === 'listResponseMessage' && pickedReplyText({ listResponseMessage: result })) {
      return pickedReplyText({ listResponseMessage: result });
    }

    if (typeKey === 'listResponseMessage') {
      const responseTitle = result?.title || 'Unknown';
      const responseDescription = result?.description || 'Unknown';
      const responseRowId = result?.singleSelectReply?.selectedRowId || 'Unknown';

      const formattedResponseList =
        '*List Response:*\n\n' +
        '_Title_: ' +
        responseTitle +
        '\n' +
        '_Description_: ' +
        responseDescription +
        '\n' +
        '_ID_: ' +
        responseRowId;
      return formattedResponseList;
    }

    return result;
  }

  public getConversationMessage(msg: any) {
    const types = this.getTypeMessage(msg);

    const messageContent = this.getMessageContent(types);

    return messageContent;
  }

  // LOGICFY (2026-12-09): who wrote a group message, as the inbox shows it above the
  // text ("+57 315 3286425 - Angélica"). Upstream always built "<phone> - <pushName>"
  // from participantAlt or the participant, so a member who hides their number showed
  // their LID formatted as a phone ("+1 21947006443589"), and a copy resent by the
  // phone, which carries no pushName, showed the raw "121947006443589@lid" as the name.
  // Now: the number only when it is a real one (participantAlt, which the WhatsApp
  // service also fills from the LID mapping store, or a phone-addressed participant);
  // the name from pushName, else the name this gateway last saw for that member; the
  // username when WhatsApp sends one (newer Baileys); never a LID.
  private async groupSenderLabel(instance: InstanceDto, body: any): Promise<string> {
    const { phone, username, name } = await this.groupSenderInfo(instance, body);
    const who = [phone || (username ? `@${username}` : ''), name].filter(Boolean);
    return who.length ? who.join(' - ') : '~';
  }

  // LOGICFY (2026-12-11): the pieces of groupSenderLabel — also sent with a member's reaction.
  private async groupSenderInfo(
    instance: InstanceDto,
    body: any,
  ): Promise<{ participant: string; phone: string; username: string; name: string }> {
    const key = body?.key || {};
    const participant: string = key.participant || '';
    const phoneJid: string =
      key.participantAlt && !String(key.participantAlt).includes('@lid')
        ? key.participantAlt
        : participant.endsWith('@s.whatsapp.net')
          ? participant
          : '';

    let phone = '';
    if (phoneJid) {
      const digits = phoneJid.split('@')[0].split(':')[0];
      phone = parsePhoneNumberFromString(`+${digits}`)?.formatInternational() || `+${digits}`;
    }

    // Remember each member's name: a copy without pushName then still shows it.
    const nameKey = `${instance.instanceName}:groupMemberName-${participant}`;
    let name = this.groupMemberName(body?.pushName, participant);
    if (name && participant) {
      await this.cache.set(nameKey, name, 30 * 24 * 60 * 60);
    } else if (participant) {
      name = this.groupMemberName(await this.cache.get(nameKey), participant);
    }
    if (!name) {
      try {
        const jids = [participant, phoneJid].filter(Boolean);
        const known = jids.length
          ? await this.prismaRepository.contact.findFirst({
              where: { instanceId: instance.instanceId, remoteJid: { in: jids } },
              select: { pushName: true },
            })
          : null;
        name = this.groupMemberName(known?.pushName, participant);
      } catch (error) {
        this.logger.verbose(`LOGICFY: group member name lookup failed: ${error?.message}`);
      }
    }

    const username = typeof key.participantUsername === 'string' ? key.participantUsername.replace(/^@/, '') : '';
    return { participant, phone, username, name };
  }

  // A usable display name for a group member, or '' when WhatsApp gave none: Evolution
  // falls back to the participant JID (or its digits) when pushName is missing.
  private groupMemberName(pushName: unknown, participantJid: string): string {
    const name = typeof pushName === 'string' ? pushName.trim() : '';
    if (!name || name.includes('@')) return '';
    const digits = (participantJid || '').split('@')[0].split(':')[0];
    if (digits && name === digits) return '';
    return name;
  }

  public async eventWhatsapp(event: string, instance: InstanceDto, body: any) {
    try {
      const waInstance = this.waMonitor.waInstances[instance.instanceName];

      if (!waInstance) {
        this.logger.warn('wa instance not found');
        return null;
      }

      const client = await this.clientCw(instance);

      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      if (this.provider?.ignoreJids && this.provider?.ignoreJids.length > 0) {
        const ignoreJids: any = this.provider?.ignoreJids;

        let ignoreGroups = false;
        let ignoreContacts = false;

        if (ignoreJids.includes('@g.us')) {
          ignoreGroups = true;
        }

        if (ignoreJids.includes('@s.whatsapp.net')) {
          ignoreContacts = true;
        }

        if (ignoreGroups && body?.key?.remoteJid.endsWith('@g.us')) {
          this.logger.warn('Ignoring message from group: ' + body?.key?.remoteJid);
          return;
        }

        if (ignoreContacts && body?.key?.remoteJid.endsWith('@s.whatsapp.net')) {
          this.logger.warn('Ignoring message from contact: ' + body?.key?.remoteJid);
          return;
        }

        if (ignoreJids.includes(body?.key?.remoteJid)) {
          this.logger.warn('Ignoring message from jid: ' + body?.key?.remoteJid);
          return;
        }
      }

      if (event === 'messages.upsert' || event === 'send.message') {
        // LOGICFY: Baileys runs with emitOwnEvents: false, so a fromMe messages.upsert never
        // comes from this instance's own sends (the AI's, or replies typed in Chatwoot): it
        // was typed in WhatsApp on the phone, WhatsApp Web or desktop. Those arrive as
        // event 'send.message' or not at all. See whatsappAppAttributes().
        const typedInWhatsappApp = event === 'messages.upsert' && body?.key?.fromMe === true;
        this.logger.info(`[${event}] New message received - Instance: ${messageLogSummary(body)}`);
        if (body.key.remoteJid === 'status@broadcast') {
          return;
        }

        if (body.message?.ephemeralMessage?.message) {
          body.message = {
            ...body.message?.ephemeralMessage?.message,
          };
        }

        // LOGICFY (owner, 2026-12-17): photos and videos sent together (an album) come one by one,
        // each wrapped as `associatedChildMessage.message.imageMessage` (WhatsApp since Oct 2026).
        // Nothing here knew the wrapper, so every one was dropped as "no body message found":
        // production 2026-12-17, 0 of 302 album photos in 14 days reached the inbox, from customers on
        // 10 lines. The photo inside is sent like any photo (the inbox groups 4+ into an album).
        // `body` is reassigned, not mutated: the caller saves it as the raw message afterwards.
        // The album's own header (`albumMessage`: how many photos and videos) has nothing to show.
        const albumItem = body.message?.associatedChildMessage?.message;
        if (albumItem) {
          const innerType = Object.keys(albumItem).find((key) => key !== 'messageContextInfo') || body.messageType;
          body = { ...body, message: { ...albumItem }, messageType: innerType };
        }

        // LOGICFY (owner, 2026-12-17): contacts, locations, templates, lists, buttons and product
        // carousels keep their structure for the inbox (content_attributes.logicfy_rich), read here
        // before the template is flattened. The text below stays for the AI and the search.
        const richResult = buildLogicfyRich(body.message);

        // LOGICFY: a template from another business becomes plain text or media here. `body` is reassigned, not
        // mutated, because the caller saves this object as the raw message afterwards. Its text is already
        // formatted, so the link buttons are not mangled below.
        const isTemplateMessage = !!body.message?.templateMessage;
        if (isTemplateMessage) {
          body = {
            ...body,
            ...flattenTemplateMessage(body.message.templateMessage, i18next.t('cw.templateMessage.noText'), (text) =>
              this.whatsappToChatwootMarkdown(text),
            ),
          };
        }

        const originalMessage = await this.getConversationMessage(body.message);
        let bodyMessage =
          originalMessage && !isTemplateMessage ? this.whatsappToChatwootMarkdown(originalMessage) : originalMessage;

        // LOGICFY (2026-12-17): a list, an old buttons message or a product read "*List Menu:* _Title_:
        // Unknown…" or nothing at all (buttons messages were dropped as "no body message found").
        const rebuildsText =
          !!richResult &&
          !isTemplateMessage &&
          !!(
            body.message?.listMessage ||
            body.message?.buttonsMessage ||
            body.message?.productMessage ||
            body.message?.interactiveMessage
          );
        if (rebuildsText) {
          bodyMessage = this.whatsappToChatwootMarkdown(richPlainText(richResult.rich)) || bodyMessage;
        }

        if (bodyMessage && bodyMessage.includes('/survey/responses/') && bodyMessage.includes('http')) {
          return;
        }

        const quotedId = body.contextInfo?.stanzaId || body.message?.contextInfo?.stanzaId;

        let quotedMsg = null;

        if (quotedId)
          quotedMsg = await this.prismaRepository.message.findFirst({
            where: {
              key: {
                path: ['id'],
                equals: quotedId,
              },
              chatwootMessageId: {
                not: null,
              },
            },
          });

        let isMedia = this.isMediaMessage(body.message);

        const adsMessage = this.getAdsMessage(body);

        const reactionMessage = this.getReactionMessage(body.message);
        const isInteractiveButtonMessage = this.isInteractiveButtonMessage(body.messageType, body.message);
        // LOGICFY (2026-12-17): only a PIX payment card takes the interactive branch below; every other
        // interactive message is sent with its text and logicfy_rich (before, the branch took them all
        // and sent nothing: production had 37 interactive messages, none reached the inbox).
        const isPixPayment = (body.message?.interactiveMessage?.nativeFlowMessage?.buttons || []).some(
          (button: any) => button?.name === 'payment_info',
        );

        if (!bodyMessage && !isMedia && !reactionMessage && !(isInteractiveButtonMessage && isPixPayment)) {
          this.logger.warn('no body message found');
          return;
        }

        // LOGICFY (2026-12-06): a reaction is kept on the message it reacts to (Chatwoot's
        // Logicfy::MessageReactions), never posted as a message: logicfy's AI must not answer a 👍,
        // and a reaction must not open a conversation.
        if (reactionMessage) {
          await this.logicfyRecordReaction(instance, body, reactionMessage);
          return;
        }

        const getConversation = await this.createConversationWithRetry(instance, body);

        if (!getConversation) {
          // Loud, greppable: this is a customer message being dropped on the floor.
          this.logger.error(
            `DROPPED MESSAGE: could not resolve a Chatwoot conversation for ${body?.key?.remoteJid} ` +
              `(messageId=${body?.key?.id}, instance=${instance.instanceName}) after retries`,
          );
          return;
        }

        const messageType = body.key.fromMe ? 'outgoing' : 'incoming';

        // LOGICFY: a template header that will not download must not lose the template's text.
        let templateMedia: any = null;
        if (isMedia && isTemplateMessage) {
          try {
            templateMedia = await waInstance?.getBase64FromMediaMessage({ message: { ...body } });
          } catch (error) {
            this.logger.warn(`Template media download failed, sending its text only: ${error}`);
          }
          if (!templateMedia?.base64) {
            isMedia = false;
            bodyMessage = bodyMessage || i18next.t('cw.templateMessage.noText');
          }
        }

        // LOGICFY (2026-12-11): a file too large to hold, or that won't download, comes as a text
        // message with a "file not brought" card instead of disappearing.
        let downloadBase64: any = templateMedia;
        if (isMedia && !downloadBase64) {
          const got = await this.logicfyMediaForChatwoot(waInstance, body);
          downloadBase64 = got.media;
          if (got.notBrought) {
            body.logicfyFileNotBrought = got.notBrought;
            isMedia = false;
            bodyMessage = bodyMessage || got.notBrought.name || '';
          }
        }

        // LOGICFY (2026-12-17): a carousel's (or a product's) pictures go as further attachments of
        // the same message; logicfy_rich says which card each one belongs to. With no header file the
        // first picture becomes the message's file.
        if (richResult) {
          const pictures = await this.logicfyRichPictures(waInstance, body, richResult);
          const start = isMedia ? 1 : 0;
          let next = start;
          const indexes = pictures.map((picture) => (picture ? next++ : null));
          const files = pictures.filter(Boolean);
          body.logicfyRich = attachCardMedia(richResult, indexes);
          if (!isMedia && files.length) {
            downloadBase64 = { base64: files[0].buffer.toString('base64'), mimetype: files[0].mimetype };
            isMedia = true;
            body.logicfyExtraFiles = files.slice(1);
          } else {
            body.logicfyExtraFiles = files;
          }
        }

        if (isMedia) {
          let nameFile: string;
          const messageBody = body?.message[body?.messageType];
          const originalFilename =
            messageBody?.fileName || messageBody?.filename || messageBody?.message?.documentMessage?.fileName;
          if (originalFilename) {
            const parsedFile = path.parse(originalFilename);
            if (parsedFile.name && parsedFile.ext) {
              nameFile = `${parsedFile.name}-${Math.floor(Math.random() * (99 - 10 + 1) + 10)}${parsedFile.ext}`;
            }
          }

          if (!nameFile) {
            nameFile = `${Math.random().toString(36).substring(7)}.${mimeTypes.extension(downloadBase64.mimetype) || ''}`;
          }

          const fileData = Buffer.from(downloadBase64.base64, 'base64');

          const fileStream = new Readable();
          fileStream._read = () => {};
          fileStream.push(fileData);
          fileStream.push(null);

          if (body.key.remoteJid.includes('@g.us')) {
            const sender = await this.groupSenderLabel(instance, body);

            let content: string;

            if (!body.key.fromMe) {
              content = bodyMessage ? `**${sender}:**\n\n${bodyMessage}` : `**${sender}:**`;
            } else {
              content = bodyMessage || '';
            }

            const send = await this.sendData(
              getConversation,
              fileStream,
              nameFile,
              messageType,
              content,
              instance,
              body,
              'WAID:' + body.key.id,
              quotedMsg,
              typedInWhatsappApp,
            );

            if (!send) {
              this.logger.warn('message not sent');
              return;
            }

            return send;
          } else {
            const send = await this.sendData(
              getConversation,
              fileStream,
              nameFile,
              messageType,
              bodyMessage,
              instance,
              body,
              'WAID:' + body.key.id,
              quotedMsg,
              typedInWhatsappApp,
            );

            if (!send) {
              this.logger.warn('message not sent');
              return;
            }

            return send;
          }
        }

        if (reactionMessage) {
          if (reactionMessage.text) {
            const send = await this.createMessage(
              instance,
              getConversation,
              reactionMessage.text,
              messageType,
              false,
              [],
              {
                message: { extendedTextMessage: { contextInfo: { stanzaId: reactionMessage.key.id } } },
              },
              'WAID:' + body.key.id,
              quotedMsg,
              typedInWhatsappApp,
            );
            if (!send) {
              this.logger.warn('message not sent');
              return;
            }
          }

          return;
        }

        if (isInteractiveButtonMessage && isPixPayment) {
          const buttons = body.message.interactiveMessage.nativeFlowMessage.buttons;
          this.logger.info('is Interactive Button Message: ' + JSON.stringify(buttons));

          for (const button of buttons) {
            const buttonParams = JSON.parse(button.buttonParamsJson);
            const paymentSettings = buttonParams.payment_settings;

            if (button.name === 'payment_info' && paymentSettings[0].type === 'pix_static_code') {
              const pixSettings = paymentSettings[0].pix_static_code;
              const pixKeyType = (() => {
                switch (pixSettings.key_type) {
                  case 'EVP':
                    return 'Chave Aleatória';
                  case 'EMAIL':
                    return 'E-mail';
                  case 'PHONE':
                    return 'Telefone';
                  default:
                    return pixSettings.key_type;
                }
              })();
              const pixKey = pixSettings.key_type === 'PHONE' ? pixSettings.key.replace('+55', '') : pixSettings.key;
              const content = `*${pixSettings.merchant_name}*\nChave PIX: ${pixKey} (${pixKeyType})`;

              const send = await this.createMessage(
                instance,
                getConversation,
                content,
                messageType,
                false,
                [],
                body,
                'WAID:' + body.key.id,
                quotedMsg,
                typedInWhatsappApp,
              );
              if (!send) this.logger.warn('message not sent');
            } else {
              this.logger.warn('Interactive Button Message not mapped');
            }
          }
          return;
        }

        const isAdsMessage = (adsMessage && adsMessage.title) || adsMessage.body || adsMessage.thumbnailUrl;
        if (isAdsMessage) {
          const imgBuffer = await axios.get(adsMessage.thumbnailUrl, { responseType: 'arraybuffer' });

          const extension = mimeTypes.extension(imgBuffer.headers['content-type']);
          const mimeType = extension && mimeTypes.lookup(extension);

          if (!mimeType) {
            this.logger.warn('mimetype of Ads message not found');
            return;
          }

          const random = Math.random().toString(36).substring(7);
          const nameFile = `${random}.${mimeTypes.extension(mimeType)}`;
          const fileData = Buffer.from(imgBuffer.data, 'binary');

          const img = await Jimp.read(fileData);
          await img.cover({
            w: 320,
            h: 180,
          });
          const processedBuffer = await img.getBuffer(JimpMime.png);

          const fileStream = new Readable();
          fileStream._read = () => {}; // _read is required but you can noop it
          fileStream.push(processedBuffer);
          fileStream.push(null);

          const truncStr = (str: string, len: number) => {
            if (!str) return '';

            return str.length > len ? str.substring(0, len) + '...' : str;
          };

          const title = truncStr(adsMessage.title, 40);
          const description = truncStr(adsMessage?.body, 75);

          const send = await this.sendData(
            getConversation,
            fileStream,
            nameFile,
            messageType,
            `${bodyMessage}\n\n\n**${title}**\n${description}\n${adsMessage.sourceUrl}`,
            instance,
            body,
            'WAID:' + body.key.id,
            undefined,
            typedInWhatsappApp,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        }

        if (body.key.remoteJid.includes('@g.us')) {
          const sender = await this.groupSenderLabel(instance, body);

          let content: string;

          if (!body.key.fromMe) {
            content = `**${sender}:**\n\n${bodyMessage}`;
          } else {
            content = `${bodyMessage}`;
          }

          const send = await this.createMessage(
            instance,
            getConversation,
            content,
            messageType,
            false,
            [],
            body,
            'WAID:' + body.key.id,
            quotedMsg,
            typedInWhatsappApp,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        } else {
          const send = await this.createMessage(
            instance,
            getConversation,
            bodyMessage,
            messageType,
            false,
            [],
            body,
            'WAID:' + body.key.id,
            quotedMsg,
            typedInWhatsappApp,
          );

          if (!send) {
            this.logger.warn('message not sent');
            return;
          }

          return send;
        }
      }

      if (event === Events.MESSAGES_DELETE) {
        const chatwootDelete = this.configService.get<Chatwoot>('CHATWOOT').MESSAGE_DELETE;

        if (chatwootDelete === true) {
          if (!body?.key?.id) {
            this.logger.warn('message id not found');
            return;
          }

          const message = await this.getMessageByKeyId(instance, body.key.id);

          if (message?.chatwootMessageId && message?.chatwootConversationId) {
            await this.prismaRepository.message.deleteMany({
              where: {
                key: {
                  path: ['id'],
                  equals: body.key.id,
                },
                instanceId: instance.instanceId,
              },
            });

            return await client.messages.delete({
              accountId: this.provider.accountId,
              conversationId: message.chatwootConversationId,
              messageId: message.chatwootMessageId,
            });
          }
        }
      }

      if (event === 'messages.edit' || event === 'send.message.update') {
        const editedMessageContentRaw =
          body?.editedMessage?.conversation ??
          body?.editedMessage?.extendedTextMessage?.text ??
          body?.editedMessage?.imageMessage?.caption ??
          body?.editedMessage?.videoMessage?.caption ??
          body?.editedMessage?.documentMessage?.caption ??
          (typeof body?.text === 'string' ? body.text : undefined);

        const editedMessageContent = (editedMessageContentRaw ?? '').trim();

        if (!editedMessageContent) {
          this.logger.info('[CW.EDIT] Conteúdo vazio — ignorando (DELETE tratará se for revoke).');
          return;
        }

        const message = await this.getMessageByKeyId(instance, body?.key?.id);

        if (!message) {
          this.logger.warn('Message not found for edit event');
          return;
        }

        const key = message.key as WAMessageKey;

        const messageType = key?.fromMe ? 'outgoing' : 'incoming';

        // LOGICFY: 'messages.edit' comes from a messages.upsert protocol message, and Baileys runs with
        // emitOwnEvents: false, so an edit of one of our own messages that arrives here was made in WhatsApp
        // itself (phone app, WhatsApp Web, desktop); edits made from Chatwoot arrive as 'send.message.update'.
        // Mark it like the messages typed there, or its "Edited" copy looks like the AI's. See
        // whatsappAppAttributes().
        const editedInWhatsappApp = event === 'messages.edit' && key?.fromMe === true;

        if (message && message.chatwootConversationId && message.chatwootMessageId) {
          // Criar nova mensagem com formato: "Mensagem editada:\n\nteste1"
          const editedText = `\n\n\`${i18next.t('cw.message.edited')}:\`\n\n${editedMessageContent}`;

          const send = await this.createMessage(
            instance,
            message.chatwootConversationId,
            editedText,
            messageType,
            false,
            [],
            {
              message: { extendedTextMessage: { contextInfo: { stanzaId: key.id } } },
            },
            'WAID:' + body.key.id,
            null,
            editedInWhatsappApp,
          );
          if (!send) {
            this.logger.warn('edited message not sent');
            return;
          }
        }
        return;
      }

      if (event === 'messages.read') {
        if (!body?.key?.id || !body?.key?.remoteJid) {
          this.logger.warn('message id not found');
          return;
        }

        const message = await this.getMessageByKeyId(instance, body.key.id);
        const conversationId = message?.chatwootConversationId;
        const contactInboxSourceId = message?.chatwootContactInboxSourceId;

        if (conversationId) {
          let sourceId = contactInboxSourceId;
          const inbox = (await this.getInbox(instance)) as inbox & {
            inbox_identifier?: string;
          };

          if (!sourceId && inbox) {
            const conversation = (await client.conversations.get({
              accountId: this.provider.accountId,
              conversationId: conversationId,
            })) as conversation_show & {
              last_non_activity_message: { conversation: { contact_inbox: contact_inboxes } };
            };
            sourceId = conversation.last_non_activity_message?.conversation?.contact_inbox?.source_id;
          }

          if (sourceId && inbox?.inbox_identifier) {
            const url =
              `/public/api/v1/inboxes/${inbox.inbox_identifier}/contacts/${sourceId}` +
              `/conversations/${conversationId}/update_last_seen`;
            await chatwootRequest(this.getClientCwConfig(), {
              method: 'POST',
              url: url,
            });
          }
        }
        return;
      }

      if (event === 'status.instance') {
        const data = body;
        const inbox = await this.getInbox(instance);

        if (!inbox) {
          this.logger.warn('inbox not found');
          return;
        }

        const msgStatus = i18next.t('cw.inbox.status', {
          inboxName: inbox.name,
          state: data.status,
        });

        await this.createBotMessage(instance, msgStatus, 'incoming');
      }

      if (event === 'connection.update' && body.status === 'open') {
        const waInstance = this.waMonitor.waInstances[instance.instanceName];
        if (!waInstance) return;

        const now = Date.now();
        const timeSinceLastNotification = now - (waInstance.lastConnectionNotification || 0);

        // Se a conexão foi estabelecida via QR code, notifica imediatamente.
        if (waInstance.qrCode && waInstance.qrCode.count > 0) {
          const msgConnection = i18next.t('cw.inbox.connected');
          await this.createBotMessage(instance, msgConnection, 'incoming');
          waInstance.qrCode.count = 0;
          waInstance.lastConnectionNotification = now;
          chatwootImport.clearAll(instance);
        }
        // Se não foi via QR code, verifica o throttling.
        else if (timeSinceLastNotification >= 30000) {
          const msgConnection = i18next.t('cw.inbox.connected');
          await this.createBotMessage(instance, msgConnection, 'incoming');
          waInstance.lastConnectionNotification = now;
        } else {
          this.logger.warn(
            `Connection notification skipped for ${instance.instanceName} - too frequent (${timeSinceLastNotification}ms since last)`,
          );
        }
      }

      if (event === 'qrcode.updated') {
        if (body.statusCode === 500) {
          const erroQRcode = `🚨 ${i18next.t('qrlimitreached')}`;
          return await this.createBotMessage(instance, erroQRcode, 'incoming');
        } else {
          const fileData = Buffer.from(body?.qrcode.base64.replace('data:image/png;base64,', ''), 'base64');

          const fileStream = new Readable();
          fileStream._read = () => {};
          fileStream.push(fileData);
          fileStream.push(null);

          await this.createBotQr(
            instance,
            i18next.t('qrgeneratedsuccesfully'),
            'incoming',
            fileStream,
            `${instance.instanceName}.png`,
          );

          let msgQrCode = `⚡️${i18next.t('qrgeneratedsuccesfully')}\n\n${i18next.t('scanqr')}`;

          if (body?.qrcode?.pairingCode) {
            msgQrCode =
              msgQrCode +
              `\n\n*Pairing Code:* ${body.qrcode.pairingCode.substring(0, 4)}-${body.qrcode.pairingCode.substring(
                4,
                8,
              )}`;
          }

          await this.createBotMessage(instance, msgQrCode, 'incoming');
        }
      }
    } catch (error) {
      this.logger.error(error);
    }
  }

  public normalizeJidIdentifier(remoteJid: string) {
    if (!remoteJid) {
      return '';
    }
    if (remoteJid.includes('@lid')) {
      return remoteJid;
    }
    return remoteJid.replace(/:\d+/, '').split('@')[0];
  }

  public startImportHistoryMessages(instance: InstanceDto) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    this.createBotMessage(instance, i18next.t('cw.import.startImport'), 'incoming');
  }

  public isImportHistoryAvailable() {
    const uri = this.configService.get<Chatwoot>('CHATWOOT').IMPORT.DATABASE.CONNECTION.URI;

    if (!uri || typeof uri !== 'string') {
      return false;
    }

    // Only a real PostgreSQL connection string enables direct DB import.
    // Reject placeholders and disabled flags ("false", "0", "1", empty, etc.)
    // which were previously treated as valid and caused `getaddrinfo ENOTFOUND`
    // errors when the pg pool tried to resolve them as a hostname.
    return (
      (uri.startsWith('postgres://') || uri.startsWith('postgresql://')) &&
      uri !== 'postgres://user:password@hostname:port/dbname'
    );
  }

  public addHistoryMessages(instance: InstanceDto, messagesRaw: MessageModel[]) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    chatwootImport.addHistoryMessages(instance, messagesRaw);
  }

  public addHistoryContacts(instance: InstanceDto, contactsRaw: ContactModel[]) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    return chatwootImport.addHistoryContacts(instance, contactsRaw);
  }

  public async importHistoryMessages(instance: InstanceDto) {
    if (!this.isImportHistoryAvailable()) {
      return;
    }

    this.createBotMessage(instance, i18next.t('cw.import.importingMessages'), 'incoming');

    const totalMessagesImported = await chatwootImport.importHistoryMessages(
      instance,
      this,
      await this.getInbox(instance),
      this.provider,
    );
    this.updateContactAvatarInRecentConversations(instance);

    const msg = Number.isInteger(totalMessagesImported)
      ? i18next.t('cw.import.messagesImported', { totalMessagesImported })
      : i18next.t('cw.import.messagesException');

    this.createBotMessage(instance, msg, 'incoming');

    return totalMessagesImported;
  }

  public async updateContactAvatarInRecentConversations(instance: InstanceDto, limitContacts = 100) {
    try {
      if (!this.isImportHistoryAvailable()) {
        return;
      }

      const client = await this.clientCw(instance);
      if (!client) {
        this.logger.warn('client not found');
        return null;
      }

      const inbox = await this.getInbox(instance);
      if (!inbox) {
        this.logger.warn('inbox not found');
        return null;
      }

      const recentContacts = await chatwootImport.getContactsOrderByRecentConversations(
        inbox,
        this.provider,
        limitContacts,
      );

      const contactIdentifiers = recentContacts
        .map((contact) => contact.identifier)
        .filter((identifier) => identifier !== null);

      const contactsWithProfilePicture = (
        await this.prismaRepository.contact.findMany({
          where: {
            instanceId: instance.instanceId,
            id: {
              in: contactIdentifiers,
            },
            profilePicUrl: {
              not: null,
            },
          },
        })
      ).reduce((acc: Map<string, ContactModel>, contact: ContactModel) => acc.set(contact.id, contact), new Map());

      recentContacts.forEach(async (contact) => {
        if (contactsWithProfilePicture.has(contact.identifier)) {
          client.contacts.update({
            accountId: this.provider.accountId,
            id: contact.id,
            data: {
              avatar_url: contactsWithProfilePicture.get(contact.identifier).profilePictureUrl || null,
            },
          });
        }
      });
    } catch (error) {
      this.logger.error(`Error on update avatar in recent conversations: ${error.toString()}`);
    }
  }

  public async syncLostMessages(
    instance: InstanceDto,
    chatwootConfig: ChatwootDto,
    prepareMessage: (message: any) => any,
  ) {
    try {
      if (!this.isImportHistoryAvailable()) {
        return;
      }
      if (!this.configService.get<Database>('DATABASE').SAVE_DATA.MESSAGE_UPDATE) {
        return;
      }

      const inbox = await this.getInbox(instance);

      const sqlMessages = `select * from messages m
      where account_id = ${chatwootConfig.accountId}
      and inbox_id = ${inbox.id}
      and created_at >= now() - interval '6h'
      order by created_at desc`;

      const messagesData = (await this.pgClient.query(sqlMessages))?.rows;
      const ids: string[] = messagesData
        .filter((message) => !!message.source_id)
        .map((message) => message.source_id.replace('WAID:', ''));

      const savedMessages = await this.prismaRepository.message.findMany({
        where: {
          Instance: { name: instance.instanceName },
          messageTimestamp: { gte: Number(dayjs().subtract(6, 'hours').unix()) },
          AND: ids.map((id) => ({ key: { path: ['id'], not: id } })),
        },
      });

      const filteredMessages = savedMessages.filter(
        (msg: any) => !chatwootImport.isIgnorePhoneNumber(msg.key?.remoteJid),
      );
      const messagesRaw: any[] = [];
      for (const m of filteredMessages) {
        if (!m.message || !m.key || !m.messageTimestamp) {
          continue;
        }

        if (Long.isLong(m?.messageTimestamp)) {
          m.messageTimestamp = m.messageTimestamp?.toNumber();
        }

        messagesRaw.push(prepareMessage(m as any));
      }

      this.addHistoryMessages(
        instance,
        messagesRaw.filter((msg) => !chatwootImport.isIgnorePhoneNumber(msg.key?.remoteJid)),
      );

      await chatwootImport.importHistoryMessages(instance, this, inbox, this.provider);
      const waInstance = this.waMonitor.waInstances[instance.instanceName];
      waInstance.clearCacheChatwoot();
    } catch {
      return;
    }
  }
}
