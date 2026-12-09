/**
 * LOGICFY (2026-12-09, owner: "follow WhatsApp"): the inbox contact's name follows the title
 * WhatsApp shows for a contact the business has not saved.
 *
 * - Phone number hidden (the contact is known only by its LID): WhatsApp shows `@username`,
 *   with the WhatsApp name as "~name" beside it. The inbox name becomes `@username`.
 * - Phone number visible: unchanged; the inbox keeps the WhatsApp name it was created with.
 *
 * The name changes only while it is still automatic. Once someone renames the contact, it is
 * theirs. `additional_attributes.logicfy_auto_name` records the last name set here, so a
 * later username change can follow it. For contacts from before this existed, a name equal to
 * the WhatsApp name, the bare username or the ID counts as automatic.
 *
 * The username and the WhatsApp name are also kept in `additional_attributes` for the
 * contact panel, which shows both lines: the username where the inbox already keeps WhatsApp
 * Cloud usernames (`social_whatsapp_user_name` and `social_profiles.whatsapp`, which the
 * logicfy CRM reads too), the WhatsApp name as `whatsapp_name`.
 * The identifier stays the LID: a username can change, the LID does not.
 */

export type InboxContact = {
  name?: string | null;
  identifier?: string | null;
  phone_number?: string | null;
  additional_attributes?: Record<string, unknown> | null;
};

export type WhatsAppIdentity = {
  /** With or without the leading "@". */
  username?: string | null;
  /** The customer's own WhatsApp name (pushName). Never the business's own. */
  whatsappName?: string | null;
};

export type ContactIdentityUpdate = {
  name?: string;
  additional_attributes: Record<string, unknown>;
};

/** The username already on the contact, wherever the inbox keeps it. */
export function storedUsername(attrs: Record<string, unknown>): string | null {
  const profiles = attrs.social_profiles as Record<string, unknown> | undefined;
  return normalizeUsername(attrs.social_whatsapp_user_name) || normalizeUsername(profiles?.whatsapp);
}

/** "@Vane_Santander" or "Vane_Santander" -> "Vane_Santander"; anything else -> null. */
export function normalizeUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const username = value.trim().replace(/^@+/, '');
  // WhatsApp usernames are letters, digits, periods and underscores; anything with spaces or
  // other characters is not one, and must not become a contact name.
  return /^[\p{L}\p{N}._]{1,64}$/u.test(username) ? username : null;
}

/** A contact filed under its LID with no real phone: the same rule the contact panel uses. */
export function isPhoneHidden(contact: InboxContact): boolean {
  const identifier = contact.identifier || '';
  if (!identifier.endsWith('@lid')) return false;
  const phoneDigits = (contact.phone_number || '').replace(/\D/g, '');
  return !phoneDigits || phoneDigits === identifier.split('@')[0];
}

function isAutomaticName(contact: InboxContact, identity: WhatsAppIdentity, username: string | null): boolean {
  const name = (contact.name || '').trim();
  if (!name) return true;

  const attrs = contact.additional_attributes || {};
  const lastAutoName = typeof attrs.logicfy_auto_name === 'string' ? attrs.logicfy_auto_name : null;
  if (lastAutoName !== null) return name === lastAutoName;

  const identifier = contact.identifier || '';
  const digits = identifier.split('@')[0];
  const stored = storedUsername(attrs);
  const candidates = [
    identifier,
    digits,
    digits && `+${digits}`,
    typeof attrs.whatsapp_name === 'string' ? attrs.whatsapp_name.trim() : '',
    (identity.whatsappName || '').trim(),
    username || '',
    stored || '',
    stored ? `@${stored}` : '',
  ].filter(Boolean);
  return candidates.includes(name);
}

/**
 * What to change on an inbox contact for what WhatsApp told us, or null when nothing changes.
 * `additional_attributes` holds only the changed keys (the inbox merges them).
 */
export function contactIdentityUpdate(contact: InboxContact, identity: WhatsAppIdentity): ContactIdentityUpdate | null {
  const attrs = contact.additional_attributes || {};
  const changedAttrs: Record<string, unknown> = {};

  const username = normalizeUsername(identity.username);
  const stored = storedUsername(attrs);
  if (username && username !== stored) {
    changedAttrs.social_whatsapp_user_name = username;
    // The inbox merges additional_attributes one level deep: keep the other profiles.
    const profiles = (attrs.social_profiles as Record<string, unknown> | undefined) || {};
    changedAttrs.social_profiles = { ...profiles, whatsapp: username };
  }

  const whatsappName = (identity.whatsappName || '').trim();
  if (whatsappName && whatsappName !== attrs.whatsapp_name) changedAttrs.whatsapp_name = whatsappName;

  let name: string | undefined;
  const knownUsername = username || stored;
  if (knownUsername && isPhoneHidden(contact)) {
    const title = `@${knownUsername}`;
    if ((contact.name || '').trim() !== title && isAutomaticName(contact, identity, knownUsername)) {
      name = title;
      changedAttrs.logicfy_auto_name = title;
    }
  }

  if (!name && Object.keys(changedAttrs).length === 0) return null;
  return { ...(name ? { name } : {}), additional_attributes: changedAttrs };
}
