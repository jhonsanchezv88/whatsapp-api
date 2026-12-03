/**
 * LOGICFY (2026-11-29): which private note to leave when a Chatwoot reply could not be sent.
 *
 * The note used to be "🚨 The message could not be sent. Please check your connection.
 * Connection Closed" for every failure. When the WhatsApp line itself is gone that read
 * like an emergency about the agent's own network; and for any other failure (a file too
 * large, a bad number) "check your connection" was simply wrong. The logicfy UI now shows
 * a disconnected line before anyone writes, so the note only has to say, calmly, that this
 * one message did not go out and why. It stays: campaigns, follow-ups, scheduled messages
 * and reminders reach the customer without passing through the reply box.
 */

/** Errors Baileys and this gateway raise when there is no live WhatsApp session. */
const LINE_DOWN_ERROR = /connection (closed|lost|failure|terminated)|not connected|instance not found|logged ?out/i;

function errorText(error: unknown): string {
  if (!error) return '';
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown })?.message;
  if (typeof message === 'string') return message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * True when the send failed because the line has no open WhatsApp session.
 *
 * @param error          what the send threw (string, Error, Boom, …)
 * @param connectionState the instance's `connectionStatus.state` when it is loaded
 */
export function isLineDownError(error: unknown, connectionState?: string | null): boolean {
  if (connectionState && connectionState !== 'open') return true;
  return LINE_DOWN_ERROR.test(errorText(error));
}

/**
 * LOGICFY (2026-12-03): text people read never names the software logicfy is built on
 * (Evolution API, Chatwoot) or the internal instance name, whatever the error says.
 */
export function publicErrorText(text: string): string {
  return text
    .replace(/\bEvolution\s+API\b[^:]{0,40}?error\s*:\s*/gi, '')
    .replace(/\bEvolution(\s+API)?\b/gi, 'WhatsApp line')
    .replace(/\bChatwoot\b/gi, 'logicfy')
    .replace(/["'“]?\blogicfy-[\w-]+\b["'”]?/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** The i18n key and interpolation for the private note. */
export function sendErrorNote(
  error: unknown,
  connectionState?: string | null,
): { key: string; options: { error: string } } {
  if (isLineDownError(error, connectionState)) {
    return { key: 'cw.message.notsentDisconnected', options: { error: '' } };
  }
  const text = publicErrorText(errorText(error));
  return { key: 'cw.message.notsent', options: { error: text ? `_${text}_` : '' } };
}
