/**
 * LOGICFY: Meta AI bot senders. Baileys 7.0.0-rc.9 threw "Unknown message type" on a message
 * from a `@bot` JID before any ack, and in the offline queue that throw stopped every later
 * offline node, so customer messages arrived hours late and the connection looped every
 * 50 minutes (WhatsApp ends the stream after 50 minutes without an ack).
 *
 * Baileys 7.0.2 still cannot decode these, but now NACKs them and keeps the queue running.
 * We keep answering them through `shouldIgnoreJid` anyway: the result is the same NACK 500,
 * without Baileys logging the whole stanza as "error in handling message".
 *
 * The `<status>` stanza workaround that lived here (WhiskeySockets/Baileys#2858) was removed
 * with the 7.0.2 upgrade: Baileys acks those itself now, and a second ack from us would
 * answer each status twice.
 */
import { isJidMetaAI } from 'baileys';

export function isUnsupportedSender(jid: string | undefined) {
  return !!isJidMetaAI(jid);
}
