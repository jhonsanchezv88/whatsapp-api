# Logicfy modifications to Evolution API

_Last updated: 2026-12-17, later (photos and videos sent as an album reach the inbox — `associatedChildMessage` unwrapped). Earlier 2026-12-17 (contacts, locations, templates, lists and product carousels keep their structure for the inbox — `logicfy_rich`). Earlier 2026-12-12 (a PDF sent from logicfy carries its first-page thumbnail and page count to WhatsApp). Earlier 2026-12-09 (WhatsApp usernames: the inbox name follows WhatsApp's title for a hidden-number customer). Earlier 2026-12-09 (Baileys 7.0.0-rc.9 → 7.0.2: the `<status>` ack workaround removed, libsignal 6 log prefixes, a temporary username-arrival log, a package patch for `whatsapp-rust-bridge`). Earlier 2026-12-09 (an edit made in the WhatsApp app of one of our messages is marked `logicfy_whatsapp_app` too). Previously 2026-11-29 (the "not sent" private note is calm and says when a disconnected line was the cause). Previously 2026-11-28 (messages typed in the WhatsApp app are marked `logicfy_whatsapp_app` for the Chatwoot UI). Previously 2026-11-07 (re-pairing no longer floods Chatwoot with contact lookups). Previously 2026-11-06 (ack `<status>` stanzas and ignore `@bot` senders to end the 50-minute disconnect loop; libsignal key dumps and decrypt stack traces filtered out of the logs; whole-message logs reduced to a summary). Previously 2026-10-22 (inbox resolved by its webhook URL first, stale `nameInbox` corrected in place; 2026-10-19: name AND `Channel::Api`, wrong-inbox cache entries self-heal). Previously 2026-10-13 (typing presence relayed from Chatwoot typing events), 2026-09-04 (evening). Fork of Evolution API v2.3.7 (`jhonsanchezv88/whatsapp-api`)._

This is the authoritative list of every change this fork carries on top of upstream
Evolution API. **Read it before merging upstream** — these are the sites that will
conflict, and each entry says why the change exists so a conflict can be resolved on
purpose instead of by accident. Convention mirrors the Chatwoot fork's
`docs_for_ai_context/chatwoot_source_modifications.md` in the logicfy repo.

**When you change this fork: add or update the entry here in the same commit.**

---

## 1. LID identity handling (the load-bearing ones)

### Keep the LID when swapping in the phone JID — `2eee449c`
`src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts` (~line 1484)

When a message arrives addressed by LID with `remoteJidAlt` (the phone), upstream
overwrites `key.remoteJid` with the phone JID and **discards the LID** — the only copy
of the phone↔LID pairing WhatsApp will ever volunteer. We stash it first:
`key.remoteJidLid = <lid jid>`. logicfy's `_link_evolution_identities()` reads it to
merge contact identities; remove this and contacts silently split into two rows again.
Also declares `remoteJidLid?: string` on the key type (~line 160).

### Resolve the phone for LID-only messages from Baileys' mapping store — 2026-09-01, moved 2026-11-24 (`c257e7b2`)
`src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts` (messages.upsert,
right after `prepareMessage()`, **before** `chatwootService.eventWhatsapp`)

A LID-addressed message often carries no `remoteJidAlt` even though Baileys already
knows the phone (`signalRepository.lidMapping.getPNForLID`, learned from contact sync,
earlier traffic, and the device lookup of our own first send to a phone number). We fill
`remoteJidAlt` from the store (normalised with `jidNormalizedUser`: the store returns
`<phone>:0@s.whatsapp.net`) and set `remoteJidLid`, so the Chatwoot integration matches
the contact by phone and `createConversation` can still fall back to a LID-keyed
contact. Best-effort — an unknown mapping changes nothing. The `remoteJid` swap for
webhook consumers stays after the Chatwoot handoff.

Until 2026-11-24 this lookup sat after the Chatwoot handoff, so only the webhook ever
saw the phone; Chatwoot got the bare LID. Production account 370: a conversation opened
from the new-conversation form to +573147711600 (conv 289) got a second contact and
conversation (290) on the customer's LID-only reply. Keep it before the handoff.

### Reuse the LID-keyed Chatwoot contact for phone-addressed messages — 2026-09-01
`src/api/integrations/chatbot/chatwoot/services/chatwoot.service.ts`
(`createConversation`, after the `findContact(chatId)` miss)

A customer whose Chatwoot contact is keyed by LID (`identifier "<lid>@lid"`, no
phone_number) can still produce phone-addressed messages — typically the owner's own
fromMe reply, where WhatsApp reveals the phone even though the customer's messages never
did. Upstream then creates a SECOND, phone-keyed contact and conversation next to the
one the AI conversation lives in (logicfy production conv #111/#112). We look the
contact up by `key.remoteJidLid` via `findContactByIdentifier()` before creating, reuse
it, and teach it the phone (`phone_number: +<phone>`) so future phone lookups also
resolve to it. **The `identifier` deliberately stays `<lid>@lid`** — logicfy's manual
LID delivery finds the contact by that identifier; changing it re-splits the customer.

## 2. Chatwoot integration reliability

### Retry conversation resolution instead of dropping inbound messages — `21f6c60a`
`chatwoot.service.ts` — `createConversationWithRetry()` wraps `createConversation()`
with exponential backoff. Upstream swallowed transport errors, returned null once, and
the customer's message was silently dropped.

### Record chatwootMessageId for fromMe; don't abort on video S3 skip — `6c3214c4`
`whatsapp.baileys.service.ts` — fromMe messages now carry their Chatwoot message id
(logicfy's AI-echo detection matches on it), and a skipped S3 video upload no longer
aborts the whole message handler.

### Echo-check the outgoing message's OWN source_id — 2026-09-03
`chatwoot.service.ts` — `receiveWebhook()`, outgoing branch. Upstream skipped an
outgoing webhook as a "device echo" when `conversation.messages[0].source_id` started
with `WAID:` — but that slot holds the conversation's **latest** message at
webhook-dispatch time (~2s after creation), not necessarily the message the webhook is
about. A customer message landing in that window put its own WAID there and a genuine
composer/AI send was silently dropped (production conv 67, 2026-09-03 14:56Z — the
owner's payment link never reached the customer). Now we read `body.source_id`, falling
back to the entry in `conversation.messages` whose id matches `body.id`.

### Fix findContactByIdentifier — it always threw — 2026-09-03
`chatwoot.service.ts` — the function called `(client as any).get('contacts/search')` /
`.post('contacts/filter')`, methods ChatwootClient does not have, so **every** call
raised `TypeError: t.get is not a function`. Both callers broke: the LID-keyed contact
reuse (section 1) and createContact's 422 "already exists" fallback — the TypeError
escaped that fallback, defeated all five createConversation retries, and inbound
messages from existing LID contacts were dropped (production 2026-09-03, User271 /
User219 instances). Rewritten with `client.contacts.search()` + a raw
`contacts/filter` request (the same patterns `findContact()` uses), each wrapped so a
failed lookup degrades to null instead of throwing.

### Reject invalid import DB URI — `683b83e2`
`chatwoot.service.ts` — a malformed `CHATWOOT_IMPORT_DATABASE_CONNECTION_URI` produced
endless `getaddrinfo ENOTFOUND` noise; now rejected up front.

### Stringify non-Error objects in the send-error note — `bcf7f6bb`
`chatwoot.service.ts` — one-liner; error notes posted to Chatwoot showed
`[object Object]`.

### Resolve the inbox by name AND channel type; forget wrong-inbox cache entries — 2026-10-19
`src/api/integrations/chatbot/chatwoot/services/chatwoot.service.ts` (`getInbox`,
`createConversation`, `initInstanceChatwoot`; new private `isApiInbox`)

Upstream `getInbox()` takes the first inbox whose `name === nameInbox`, whatever its
channel, and caches it per instance. Chatwoot inbox names are neither unique nor stable:
in production account 370 a `Channel::WebWidget` inbox named "logicfy" — the instance's
own `nameInbox` — was matched on a cache miss (2026-10-19 01:13Z) and every new WhatsApp
conversation was created in the widget, where Chatwoot refuses API-created incoming
messages ("Incoming messages are only allowed in Api inboxes", HTTP 422). Customer
messages were lost silently; the owner's `fromMe` replies went through, so the
conversations looked half alive.

Now: only a `Channel::Api` inbox with the name counts (`isApiInbox`); same-named inboxes
of other channels are listed in a warning. A cached inbox that is not an API inbox is
discarded and re-resolved (so the fix lands without flushing Redis). In
`createConversation`, a cached conversation whose `inbox_id` differs from the instance's
inbox is forgotten, so the next message is filed correctly — this is what repairs the
affected contacts after deploy. `initInstanceChatwoot` applies the same filter when
deciding whether the inbox already exists. Django side (same day): rename sync and an
API-only inbox-id lookup — `docs_for_ai_context/chatwoot_message_processing.md` →
"2026-10-19" in the logicfy repo.

**2026-10-22 follow-up — resolve by webhook URL, not by name.** The 10-19 build took
the widget away but could not help an instance whose `nameInbox` was already stale:
account 370's API inbox had been renamed "logicfy WP Business" long before, the widget
was then renamed too, nothing carried "logicfy" any more, and every incoming message
was dropped after `createConversationWithRetry`'s five attempts (Chatwoot log:
contacts/filter + inboxes list at 1-2-4-8 s). `getInbox()` now first takes the single
`Channel::Api` inbox whose `webhook_url` ends in `/chatwoot/webhook/<instanceName>`
(`inboxTargetsInstance`; host ignored, public or `*.railway.internal`), and when its
name differs from `nameInbox` writes the current name back to the `Chatwoot` row,
`localChatwoot` and `provider` (`adoptInboxName`). The name match among API inboxes
is the fallback (no wired inbox, or more than one). Logicfy keeps that webhook URL
pointed at the current instance on every (re)connect (`_update_chatwoot_inbox_webhook_url`).

### Relay Chatwoot typing events as a WhatsApp presence — 2026-10-13
`src/api/integrations/chatbot/chatwoot/services/chatwoot.service.ts` (`receiveWebhook`,
before the `!body?.conversation || body.private` early return; new private
`relayTypingPresence`; `createJid` import)

The logicfy Chatwoot fork forwards `conversation_typing_on/off` to this inbox webhook
(for every agent typing in the dashboard and for logicfy's AI while it generates and
between bubbles). We send a Baileys `composing` / `paused` presence straight to the
socket (`client.presenceSubscribe` + `client.sendPresenceUpdate`), **not** through
`sendPresence()`, which awaits its `delay` and would hold the webhook request open.
Private-note typing is ignored. Errors are logged, never thrown. Upstream has no
handler for these events; the early return used to swallow them.

### Mark messages typed in the WhatsApp app — 2026-11-28
`chatwoot.service.ts` — `eventWhatsapp` (`messages.upsert` / `send.message` branch),
`createMessage()`, `sendData()`, `whatsappAppAttributes()`.

This integration posts to Chatwoot with the logicfy AI bot user's token, so a message the
business typed in WhatsApp (phone app, WhatsApp Web, desktop) showed in Chatwoot as
"Sent by: logicfy AI Agent", exactly like the AI's own messages. Such messages now carry
`content_attributes.logicfy_whatsapp_app: true`, and the logicfy Chatwoot fork draws them
as WhatsApp-app messages (green bubble, WhatsApp icon, "WhatsApp app" label).

The flag is set only for `messages.upsert` with `key.fromMe`. Baileys runs with
`emitOwnEvents: false`, so this instance's own sends (the AI's via `/message/send*`, and
replies typed in Chatwoot) never come back as an upsert: they arrive as `send.message` or
not at all. Display only — logicfy's backend still tells a person from an AI echo by the
`WAID:` source_id. If `emitOwnEvents` is ever turned on, this flag would mark the AI's
messages too: revisit it then.

2026-12-09: edits too. `messages.edit` (an edit WhatsApp sent us, from the same upsert
stream) of a `fromMe` message posts its "Edited" copy with the flag; edits made from
Chatwoot arrive as `send.message.update` and stay unmarked. Test:
`test/whatsappAppMessage.test.ts` (`npx tsx test/whatsappAppMessage.test.ts`).

Deploy gotcha: the flag reaches production only when the fork's `main` deploys. It was
built on 2026-11-28 but reached the production gateways only on 2026-12-09 15:43 UTC, so
phone-typed messages between those dates were posted without it and still look like the
AI's (production conversation 118 of account 396, message 1208067, 14:56 UTC).

## 3. Latency & logging

### Remove the 500ms webhook delay; log Chatwoot→Evolution latency — `c5eadf05`
`chatwoot.service.ts` — upstream slept 500ms before handling every Chatwoot webhook.

### Timing logs for Chatwoot→WhatsApp delivery — `594a6bab`, `c4f8022f`
`whatsapp.baileys.service.ts`, `chatwoot.service.ts` — `logger.info`-level timing
around the outbound path, added while hunting a delivery delay.

### Keep Signal keys and message bodies out of the logs — 2026-11-06
`src/utils/logRedaction.ts` (new), `src/main.ts`, `whatsapp.baileys.service.ts`,
`chatwoot.service.ts`. Test: `npx tsx test/logRedaction.test.ts` (drives the real libsignal).

libsignal logs straight to `console` with no level to configure. `Closing session:` and
its siblings print the whole SessionEntry, `privKey` included, on routine re-keying on
every instance. An undecryptable message prints one stack trace per session tried (about
100 lines per message on User386, up to 40 sessions per record), which hit Railway's 500
logs/sec limit and dropped other instances' lines.

`installLibsignalLogFilter()` patches `console.info/warn/error` by exact prefix: session
dumps are dropped, and decrypt failures become one line a minute at most,
`[libsignal] decrypt failures: N messages; session attempts by address: <addr>=<n>`. We
patch `console` rather than libsignal so the fix survives `npm ci` and Baileys upgrades;
if libsignal rewords these lines the test fails. libsignal 6.x (Baileys 7.0.2) prints
`Closing session` etc. with no colon and no entry, so the prefixes match both spellings; the
lines are still dropped because there is one per re-key. **Bad MAC and `No matching sessions` no
longer appear in the logs by those words: search for `[libsignal] decrypt failures`.**

`messageLogSummary()` replaces the five sites that logged a whole message, which printed
customer text, `messageSecret` and `mediaKey`. A summary keeps id, JIDs, fromMe, category,
type, timestamp, stub reason and retry count, so a message can still be followed by id.

### Stop the 50-minute disconnect loop — 2026-11-06, trimmed 2026-12-09
`src/utils/baileysStanzaFixes.ts`, `whatsapp.baileys.service.ts` (`shouldIgnoreJid`). Test:
`npx tsx test/baileysStanzaFixes.test.ts` (real Baileys socket).

WhatsApp waits 50 minutes for an ack, ends the stream naming the stanza
(`<stream:error><ack class=… type=… id=…/>`), and redelivers it on reconnect. Two stanzas
in Baileys 7.0.0-rc.9 never got that ack:

- **`<status>`**: contacts' statuses, now sent to some accounts as a top-level stanza
  (`<status from="status@broadcast" participant=…>`). We used to ack it ourselves
  (`ackStatusStanzas`). **Removed with the Baileys 7.0.2 upgrade (2026-12-09):** Baileys
  handles `CB:status` itself (WhiskeySockets/Baileys#2958, closes #2858), and our handler
  would have answered every status twice. With `readStatus` off our `shouldIgnoreJid`
  ignores broadcasts, so Baileys answers with `<ack class="status" error="500">`, the same
  NACK ignored group messages and old-style `<message from="status@broadcast">` statuses
  have always had without stream errors. The tests now check Baileys' own behavior, so a
  future Baileys that loses this fails there. **After the upgrade deploys, watch for
  `Stream Errored (ack)` with `class="status"`;** if it comes back, the NACK is the suspect.
- **Messages from a Meta AI `@bot` JID**: `decodeMessageNode` throws `Unknown message type`
  before any ack. In rc.9 the throw also left the offline queue stuck. 7.0.2 NACKs them and
  keeps the queue going, but still cannot decode them, so `isUnsupportedSender()` stays: it
  answers them through `shouldIgnoreJid` with the same NACK 500, and Baileys no longer logs
  the whole stanza as `error in handling message`.

### Pace the contact sync to Chatwoot — 2026-11-07
`src/utils/pacedTaskQueue.ts` (new), `whatsapp.baileys.service.ts` (`contacts.upsert`). Test:
`npx tsx test/pacedTaskQueue.test.ts`.

Pairing delivers the whole contact list in chunks. Upstream ran `findContact` and `updateContact`
for every contact at once inside `Promise.all`. When a large account re-paired in production on
2026-11-07, that made 3,345 Chatwoot requests in two minutes, about 1,200 Chatwoot requests answered
500/502 across all accounts, and 14 customer messages were dropped because `createConversation`
failed. Now one queue per gateway handles one contact at a time with a 250ms pause. It is not
awaited, because `messaging-history.set` calls this handler. The queue lives in memory, so a restart
abandons what is left; the sync is only a name and avatar refresh, so that is acceptable.

### Baileys 7.0.2 and the `whatsapp-rust-bridge` patch — 2026-12-09
`package.json` (`baileys` 7.0.2, `jimp` ~1.6.1, `patch-package` + `postinstall`),
`patches/whatsapp-rust-bridge+0.5.4.patch`, `Dockerfile` (copies `patches/` before
`npm ci`).

Upgraded from 7.0.0-rc.9 for WhatsApp usernames (`key.participantUsername`,
`key.remoteJidUsername`, `Contact.username`, `USyncQuery.withUsernameProtocol()`) and the
fixes since rc.9. 7.0.2 rather than 7.1/7.2: 7.1 restructured the package (new core and
proto packages, libsignal 7) and 7.2 maps stream error 516 to 401, which our gateway reads
as "logged out". `jimp` moved 1.6.0 → 1.6.1 only because Baileys 7.0.2 needs ≥ 1.6.1.

Sessions survive: Signal sessions, sender keys and creds made on rc.9 were resumed on 7.0.2
(both directions of a chat and a group), and the reverse, so a rollback to rc.9 is safe.
7.0.2 adds an `identity-key` key type, which our Prisma/Redis/file stores save like any
other key.

Baileys 7.x imports `whatsapp-rust-bridge`, whose `package.json` only exports an `import`
entry. `node dist/main` (production) loads it fine, but tsx (`npm start`, `dev:server`, the
tests) resolves it as CommonJS and fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`. The patch
adds `require`/`default`/`main`, the same fix upstream Evolution ships for 0.5.3 with pnpm.
Re-create it if the bridge version changes (`npx patch-package whatsapp-rust-bridge
--exclude '^$'`; the default exclude skips `package.json`).

### WhatsApp usernames in the inbox — 2026-12-09
`src/utils/whatsappIdentity.ts` (new, the rule), `chatwoot.service.ts`
(`rememberWhatsAppUsername`, `knownWhatsAppUsername`, `applyWhatsAppIdentity`,
`noteWhatsAppUsername`, and a block after the contact is found in `createConversation`),
`whatsapp.baileys.service.ts` (`whatsappUsername()` USync lookup, `noteWhatsAppUsernames` in
`messages.upsert`, usernames from `contacts.upsert`/`update`, and the contact sync no longer
writes a bare username as the name). Test: `npx tsx test/whatsappIdentity.test.ts`.

Owner (2026-12-09): follow WhatsApp. For a customer whose number is hidden, WhatsApp's title is
`@username` and the WhatsApp name shows as "~name"; the inbox name becomes `@username` while it
is still automatic (empty, the ID, the WhatsApp name, the bare username, or the last name we set,
kept in `additional_attributes.logicfy_auto_name`). A name the team typed is never replaced.
With the number visible the name stays the WhatsApp name. The username is stored where Chatwoot
keeps WhatsApp Cloud usernames (`social_whatsapp_user_name`, `social_profiles.whatsapp`), the
WhatsApp name as `whatsapp_name`; the Chatwoot fork's contact panel shows both.

Sources, all into one cache per gateway and JID (`<instance>:whatsappUsername-<jid>`, a day):
group messages (`participantUsername`), the business's own 1:1 messages (`remoteJidUsername`),
WhatsApp's contact sync, and for a hidden-number customer a USync username lookup at most once a
day. A customer's own 1:1 message carries no username. A username learned outside a 1:1 message
is applied to the inbox contact at once through the paced contact-sync queue. The identity step
in `createConversation` is not awaited, so a lookup never delays a message.

### Temporary: do WhatsApp usernames arrive? — 2026-12-09
`src/utils/usernameArrivalLog.ts` (new), `whatsapp.baileys.service.ts` (a `CB:message`
listener after `eventHandler()`). Test: `npx tsx test/usernameArrivalLog.test.ts`.

Every 10 minutes per gateway process, one WARN line:
`[usernames] 1:1 messages: N (with a username attribute: M); group messages: … ;
attributes seen: participant_username=…`. It counts incoming `<message>` stanzas from
people and groups and records attribute **names** containing "username", never values. A
Baileys issue from August 2026 showed the username fields undefined; this says whether
WhatsApp sends them to our numbers, and under which name. Remove it once answered.

## 4. Configuration

### `CHATWOOT_DISABLE_TYPING` env var — `21c466d0`
`evolution.channel.service.ts`, `whatsapp.baileys.service.ts`, `src/config/env.config.ts`
— skips the Chatwoot typing indicator on both channels when set.

---

## Upstream merge checklist

1. `git log --oneline upstream/main..develop` — every commit above should be
   re-verifiable after the merge.
2. Conflicts in `whatsapp.baileys.service.ts` around the messages.upsert handler: keep
   the `remoteJidLid` stash **before** `sendDataWebhook`/`chatbotController.emit`.
3. Conflicts in `chatwoot.service.ts` `createConversation`: keep both the retry wrapper
   and the LID-contact reuse block.
4. Grep for `LOGICFY:` — all inline fork comments carry that marker.
5. Update this file's entries and date.

## `chatwoot.service.ts` — `createConversation`: unmapped-LID fallback (2026-09-03)

`phoneNumber` is `remoteJidAlt` for LID-addressed messages, and `remoteJidAlt` only
exists when the phone behind the LID is known. For a LID-only sender it was
`undefined`, and the chatId derivation (`phoneNumber.split('@')`) threw — five retries,
then `DROPPED MESSAGE`, for **every inbound message** from such a customer. Introduced
by upstream's `946dcaeb` LID handling; surfaced when staging first deployed develop
HEAD after the Railway migration. The fix falls back to the LID itself
(`remoteJidAlt || remoteJid`), restoring the long-standing file-under-LID behaviour
the logicfy pipeline already handles. Marked `LOGICFY:` inline.

## `chatwoot.service.ts` — `waitForAttachment`: outbound media upload race (2026-09-03)

Chatwoot fires the message webhook at commit, but the attachment's upload to object
storage (R2) can complete moments later — the storage 404s if fetched immediately.
Over the public internet the cross-project latency hid the race; on Railway private
networking Evolution fetches within ~300ms and loses it, so **every real photo/video
sent from Chatwoot failed** (AxiosError 404) and never reached WhatsApp. `sendAttachment`
is now preceded by `waitForAttachment(data_url)`: a cheap Range-probe with backoff
(0/0.3/0.7/1.5/3/6s); on timeout it proceeds and lets the existing error handling fire,
so a genuinely missing file still surfaces as before.

## `whatsapp.baileys.service.ts` — `connectToWhatsapp`: await the config loaders (2026-09-03)

`loadChatwoot()` / `loadSettings()` / `loadWebhook()` / `loadProxy()` were fired without
await or catch. A boot-time Prisma hiccup rejected `loadChatwoot()` silently, leaving
`localChatwoot` at `{ enabled: false }` in memory while the DB row said enabled — the
native Chatwoot integration was dead for the instance until its next reconnect, and
every inbound message was invisibly dropped (reached the `Message` table, never
Chatwoot). Now awaited, with one retry for `loadChatwoot` since it gates all inbound
delivery. Recovery without a deploy: re-POST `/chatwoot/set` + `/instance/restart`.

## `chatwoot.service.ts` — `receiveWebhook`: the template branch must send as an integration (2026-09-04)

Upstream's `message_type === 'template'` branch calls `waInstance?.textMessage(data)`
with `isIntegration` left at its default `false`, while the `outgoing` branch a few
lines above has always passed `true`. Without it `sendMessageWithTyping()` takes its
`!isIntegration` path and pushes the message it just sent **back into Chatwoot** through
`eventWhatsapp(SEND_MESSAGE, …)`.

Chatwoot's account-level auto-resolve farewell (`MessageTemplates::Template::AutoResolve`)
is a `template` message, so every farewell appeared twice in the Chatwoot UI — once as
the bot bubble, once as an outgoing bubble authored by the Evolution bot user — while
WhatsApp correctly received one. The duplicate also carries a `WAID:` source_id, which
is precisely how logicfy recognises a message typed by a human on the phone, so each
farewell additionally put the conversation into standby and injected a fake
`[HUMAN AGENT]` turn into the AI session (production account 370). Now passes `true` and
calls `updateChatwootMessageId()` so deletes and quoted replies still resolve. Marked
`LOGICFY:`-adjacent by an explanatory comment at the site.

## `chatwoot.service.ts` — `receiveWebhook`: send THIS message's attachments, not the conversation's last (2026-09-04)

Upstream loops `for (const message of body.conversation.messages)`. Chatwoot fills that
array from `Conversations::EventDataPresenter#webhook_push_messages`, which is literally
`[messages.chat.last]` — the conversation's newest chat message **at webhook-dispatch
time**, not the message the webhook describes. Chatwoot dispatches a few seconds after
creation, so a text sent right after an image takes the slot: the image's webhook then
found no attachments, fell into the text branch with an empty body, threw
`BadRequestException('Text is required')`, and the image never left WhatsApp while the
human saw "🚨 The message could not be sent" (production conversation 133).

The triggering message is now resolved by `body.id`, falling back to the payload's own
top-level `body.attachments` (`Message#webhook_data` always carries them), and the text
branch logs a warning and skips instead of throwing when there is genuinely nothing to
send. Same trap, same file: the outgoing echo check above it had to be patched for this
array on 2026-09-03. **Treat `body.conversation.messages` as conversation context, never
as "the messages in this webhook".**

## `whatsapp.baileys.service.ts` + `chatwoot.service.ts` — the 60-second profile picture (2026-09-04)

`createConversation` calls `waInstance.profilePicture(chatId)` on every cache miss, and
`profilePicture()` called Baileys' `profilePictureUrl(jid, 'image')` with no timeout —
Baileys' default is **60s**. For a LID-only customer `chatId` is the LID's digits, so
the JID is `<lid>@s.whatsapp.net`, which does not exist and never answers. Chatwoot's
request log for staging conversation 216 shows exactly 60.0s with no traffic from
Evolution between the cache-miss 404 and the contact creation. Because the
messages.upsert handler awaits Chatwoot delivery before `sendDataWebhook`, the logicfy
webhook waited too — the customer's first message took 61s to appear anywhere. Every
cache miss paid it: first contact, Evolution restart, a deleted conversation.

Two changes, both marked `LOGICFY:` inline: `profilePicture()` passes
`PROFILE_PICTURE_TIMEOUT_MS` (8s) as Baileys' `timeoutMs`, which bounds every caller
including the REST endpoint; and `createConversation` skips the lookup entirely when
the chat is LID-only (`isLid && !remoteJidAlt`), since there is nothing to find.

## `whatsapp.baileys.service.ts` — per-leg `MEDIA TIMING` lines (2026-09-04)

The fork already logged the total time of a Chatwoot→WhatsApp media send
(`CHATWOOT SEND: attachment sent … in Nms`). A 31s video and an 18s audio on staging
could not be attributed to any leg from that number alone, so the send path now logs
each leg at INFO, all prefixed `MEDIA TIMING:` and marked `LOGICFY:` inline:

- `mediaMessage()` — `prepare=` (fetch from the source URL + encrypt + thumbnail +
  upload to WhatsApp's media servers) split into `fetch+encrypt=` and `upload=`, then
  `send=`. The upload leg is measured by wrapping the `upload` function handed to
  Baileys' `prepareWAMessageMedia` in `prepareMediaMessage()`; the measured value rides
  on the generated message as `uploadMs` (a plain extra property, ignored by the send).
- `audioWhatsapp()` — `transcode=` (source fetch + ffmpeg, overlapping) with the output
  size, then `send=` (encrypt + upload + message).
- `processAudio()` — `audio source responded in Nms`: time to first byte from the source
  (Chatwoot storage, usually), so a slow fetch is distinguishable from a slow ffmpeg.

Behaviour is unchanged; `audioWhatsapp()` now awaits the send it already returned.

## `chatwoot.service.ts` — `onSendMessageError`: a calm note, and say when the line is down (2026-11-29)

Every failed Chatwoot → WhatsApp send left the private note "🚨 The message could not be sent.
Please check your connection. {{error}}". On a line that had been disconnected (logicfy's own
number after it moved to a Cloud API inbox) that read like an emergency about the agent's own
network, and for any other failure "check your connection" was wrong. The logicfy Chatwoot UI now
shows a disconnected line before anyone writes (banner, sidebar dot, card tag), but the note stays:
campaigns, follow-ups, scheduled messages and reminders do not pass through the reply box.

- New `src/utils/sendErrorNote.ts`: `isLineDownError(error, connectionState)` — true when the
  instance's `connectionStatus.state` is not `open`, or the error says Connection Closed / lost /
  failure, not connected, Instance not found, or logged out; `sendErrorNote()` returns the key.
- `onSendMessageError` reads `waMonitor.waInstances[name]?.connectionStatus?.state` (the instance
  may be gone: Django deletes it on a remote disconnect) and uses `sendErrorNote()`.
- Translations (`en`, `es`, `pt-BR`): `cw.message.notsent` → "Not sent. {{error}}" (no 🚨);
  new `cw.message.notsentDisconnected` → "Not sent: this WhatsApp line was disconnected." The
  "not on WhatsApp" note (`cw.message.numbernotinwhatsapp`) is unchanged.
- Test: `npx tsx test/sendErrorNote.test.ts`.

**Merging upstream:** keep the `sendErrorNote()` call if upstream rewrites `onSendMessageError`;
the two keys must exist in every translation file.

## A PDF sent from logicfy shows its first page and page count on WhatsApp (2026-12-12)

A PDF sent from a phone arrives with a picture of its first page and "N pages"; one sent from
logicfy arrived as a bare file icon (`pageCount: null`, no `jpegThumbnail`). Chatwoot's send
screen already stores `content_attributes.logicfy_doc_preview = { image: "data:image/jpeg;base64,…"
(a 660x200 strip of page 1), pages: N }` on the message (Chatwoot `69818d8f6`), and the
`message_created` webhook carries `content_attributes`.

- New `src/utils/documentPreview.ts`: `documentPreviewFromAttributes()` takes only a
  `data:image/(jpeg|png|webp);base64,` URL (≤ 512 kB), downsizes it to at most 480 px wide JPEG
  (q70, a few kB) and keeps `pages` only as a positive whole number. Missing or bad → null;
  it never throws, so a bad preview never stops the file.
- `chatwoot.service.ts` `sendAttachment()` takes it as a new last argument (only for a message
  with one attachment — logicfy sends one file per message) and puts it on the `SendMediaDto`
  as `documentPreview` for documents.
- `whatsapp.baileys.service.ts` `prepareMediaMessage()` sets `jpegThumbnail`,
  `thumbnailWidth`/`thumbnailHeight` and `pageCount` on the `documentMessage` when
  `documentPreview.jpegThumbnail` is a Buffer (a REST `sendMedia` body can't make one, and the
  schema doesn't list the field).
- Test: `npx tsx test/documentPreview.test.ts`.

**Merging upstream:** keep the `documentPreview` block right after `fileName` is set in
`prepareMediaMessage`, and the extra argument at the Chatwoot `sendAttachment` call.

## Special messages keep their structure — 2026-12-17 (`3bbbc6b0`)
`src/utils/logicfyRich.ts` (new), `test/logicfyRich.test.ts`,
`src/api/integrations/chatbot/chatwoot/services/chatwoot.service.ts` (`eventWhatsapp` before
`flattenTemplateMessage`; `createMessage` / `sendData` content attributes; `logicfyRichPictures`;
`getTypeMessage` / `getMessageContent` picked replies)

Contacts, locations, other businesses' templates, interactive, list, buttons and product messages
go to Chatwoot with `content_attributes.logicfy_rich` (their header, body, footer, buttons, list
rows, carousel cards with title / price / buttons; a contact's name, company and numbers; a
location's coordinates, name, address, live). The text stays as before for logicfy's AI and the
search; lists, old buttons messages (dropped before: "no body message found") and products get
readable text; a picked list row / button is the text picked. Card and product pictures are
downloaded like a photo and sent as further `attachments[]` of the same message,
`display_only_from` telling logicfy's AI to skip them. Read before the template is flattened:
`flattenTemplateMessage` reassigns `body`, and the structure is gone after it. logicfy side:
`docs_for_ai_context/whatsapp_rich_messages.md`.

## Album photos reach the inbox — 2026-12-17
`src/api/integrations/chatbot/chatwoot/services/chatwoot.service.ts` (`eventWhatsapp`, right after the
ephemeral unwrap), `test/albumPhotos.test.ts`

Since Oct 2026 WhatsApp sends each photo/video of an album wrapped as
`associatedChildMessage.message.imageMessage` (or `videoMessage`), after an `albumMessage` header.
Nothing knew the wrapper, so each was dropped as "no body message found" (production, counted
2026-12-17: 0 of 302 album photos in 14 days reached Chatwoot, from customers on 10 lines). The item
inside is now sent like any photo. `body` is reassigned, not mutated (the caller saves the raw row).
The `albumMessage` header has nothing to show and still sends nothing.

