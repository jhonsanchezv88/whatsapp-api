-- LOGICFY (2026-12-09): group members become Chatwoot contacts only when the inbox asks.
ALTER TABLE `Setting` ADD COLUMN `groupMembersAsContacts` BOOLEAN NOT NULL DEFAULT false;
