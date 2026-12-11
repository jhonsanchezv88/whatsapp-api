// LOGICFY (owner, 2026-12-11): a 113.6 MB Word document sent to the owner's QR line never
// reached logicfy. The gateway posted it to Chatwoot through the public address, and Cloudflare
// refuses requests over 100 MB (413); the webhook to Django, which carried the file again as
// base64, got 413 ten times too. WhatsApp allows files up to 2 GB, and this gateway holds a
// whole file in memory (more than once: S3, the webhook's base64, Chatwoot), so:
//
// - LOGICFY_MEDIA_MAX_MB (default 100, like WhatsApp Cloud's document limit — owner 2026-12-11;
//   it was 200 for a few hours): above it the file is not downloaded at all. Chatwoot
//   gets a message with `logicfy_file_not_brought` (name, size, type) and the dashboard shows
//   a card saying to open it on the phone. Nothing is lost silently.
// - LOGICFY_WEBHOOK_BASE64_MAX_MB (default 25): above it the webhook to Django is sent without
//   the file's base64 (Django only used it on the manual LID path, off since 2026-09-03).
// - Uploads to Chatwoot can go over Railway's private network (chatwoot.service.ts
//   logicfyUploadTarget: LOGICFY_CHATWOOT_PUBLIC_URL / LOGICFY_CHATWOOT_PRIVATE_URL), which has
//   no 100 MB limit.
const MB = 1024 * 1024;

const megabytes = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return (Number.isFinite(parsed) && parsed > 0 ? parsed : fallback) * MB;
};

export const logicfyMediaMaxBytes = () => megabytes(process.env.LOGICFY_MEDIA_MAX_MB, 100);
export const logicfyWebhookBase64MaxBytes = () => megabytes(process.env.LOGICFY_WEBHOOK_BASE64_MAX_MB, 25);

const MEDIA_KEYS = ['documentMessage', 'imageMessage', 'videoMessage', 'audioMessage', 'stickerMessage', 'ptvMessage'];
const WRAPPERS = ['documentWithCaptionMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'ephemeralMessage'];

// fileLength arrives as a number, a string, or a protobuf Long ({ low, high, unsigned }).
export const logicfyFileLength = (value: any): number => {
  if (value == null) return 0;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value) || 0;
  if (typeof value === 'object' && 'low' in value) {
    return (Number(value.high) || 0) * 2 ** 32 + ((Number(value.low) || 0) >>> 0);
  }
  return Number(value) || 0;
};

export interface LogicfyMediaInfo {
  fileName?: string;
  fileLength: number;
  mimetype?: string;
}

const findMedia = (message: any, depth = 0): any => {
  if (!message || typeof message !== 'object' || depth > 3) return null;
  for (const key of MEDIA_KEYS) {
    if (message[key] && typeof message[key] === 'object') return message[key];
  }
  for (const key of WRAPPERS) {
    const inner = message[key]?.message;
    const found = findMedia(inner, depth + 1);
    if (found) return found;
  }
  return null;
};

export const logicfyMediaInfo = (message: any): LogicfyMediaInfo => {
  const media = findMedia(message);
  if (!media) return { fileLength: 0 };
  const fileName = media.fileName || media.title || undefined;
  return {
    fileName: typeof fileName === 'string' ? fileName : undefined,
    fileLength: logicfyFileLength(media.fileLength),
    mimetype: typeof media.mimetype === 'string' ? media.mimetype : undefined,
  };
};

export const logicfyMediaTooLarge = (message: any) => logicfyMediaInfo(message).fileLength > logicfyMediaMaxBytes();

// The webhook to Django carries the file as base64 only up to LOGICFY_WEBHOOK_BASE64_MAX_MB.
export const logicfyWebhookBase64Allowed = (message: any) =>
  logicfyMediaInfo(message).fileLength <= logicfyWebhookBase64MaxBytes();
