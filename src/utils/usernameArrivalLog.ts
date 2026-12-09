/**
 * LOGICFY (temporary, added with the Baileys 7.0.2 upgrade on 2026-12-09): do WhatsApp
 * usernames actually arrive on incoming messages?
 *
 * Baileys 7.0.2 copies `participant_username` (group sender) into `key.participantUsername`
 * and `peer_recipient_username` / `recipient_username` (1:1 chat) into
 * `key.remoteJidUsername`. A Baileys issue from August 2026 showed both undefined, so before
 * building on them we count, every 10 minutes, how many incoming message stanzas carried any
 * attribute whose name contains "username", split into 1:1 and group. Only attribute NAMES are
 * logged, never values, so a different attribute name shows up without logging anyone's
 * username.
 *
 * Remove once the question is answered (see LOGICFY_MODIFICATIONS.md).
 */

const SUMMARY_INTERVAL_MS = 10 * 60_000;
const USERNAME_ATTR = /username/i;

type Tally = {
  direct: number;
  directWithUsername: number;
  group: number;
  groupWithUsername: number;
  attrNames: Map<string, number>;
};

const emptyTally = (): Tally => ({
  direct: 0,
  directWithUsername: 0,
  group: 0,
  groupWithUsername: 0,
  attrNames: new Map(),
});

export function createUsernameArrivalCounter(emit: (line: string) => void) {
  let tally = emptyTally();

  return {
    /** Counts one incoming `<message>` stanza; reads its attribute names only. */
    count(node: { attrs?: Record<string, unknown> } | undefined) {
      const attrs = node?.attrs;
      const from = typeof attrs?.from === 'string' ? attrs.from : '';
      // Statuses, newsletters and broadcasts are not chats with a customer.
      if (!attrs || !/@(s\.whatsapp\.net|lid|g\.us)$/.test(from)) return;

      const names = Object.keys(attrs).filter((name) => USERNAME_ATTR.test(name));
      for (const name of names) tally.attrNames.set(name, (tally.attrNames.get(name) ?? 0) + 1);

      if (from.endsWith('@g.us')) {
        tally.group += 1;
        if (names.length) tally.groupWithUsername += 1;
      } else {
        tally.direct += 1;
        if (names.length) tally.directWithUsername += 1;
      }
    },

    /** Writes one line for the messages seen since the last flush, if there were any. */
    flush() {
      if (tally.direct === 0 && tally.group === 0) return;
      const attrNames = [...tally.attrNames].map(([name, count]) => `${name}=${count}`).join(' ') || 'none';
      emit(
        `[usernames] 1:1 messages: ${tally.direct} (with a username attribute: ${tally.directWithUsername}); ` +
          `group messages: ${tally.group} (with a username attribute: ${tally.groupWithUsername}); ` +
          `attributes seen: ${attrNames}`,
      );
      tally = emptyTally();
    },
  };
}

let shared: ReturnType<typeof createUsernameArrivalCounter> | undefined;

/** One counter per process, shared by every number on this gateway. */
export function usernameArrivalCounter(emit: (line: string) => void) {
  if (!shared) {
    shared = createUsernameArrivalCounter(emit);
    setInterval(() => shared?.flush(), SUMMARY_INTERVAL_MS).unref();
  }
  return shared;
}
