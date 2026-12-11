import {
  isGroupStatusMessage,
  normalizeMessageContent,
  toNumber,
  type GroupMetadata,
  type MessageUpsertType,
  type WASocket,
  type WAMessage,
} from "@whiskeysockets/baileys";
import { LRUCache } from "lru-cache";

const TARGET_GROUP_JID = process.env.GROUP_JID?.trim();
const TARGET_GROUP_NAME = process.env.GROUP_NAME?.trim();
const CATCH_UP_WINDOW_MS = 60_000;
const SPAM_WINDOW_MS = 8_000;

export const stickerModerationEnabled = Boolean(TARGET_GROUP_JID || TARGET_GROUP_NAME);

const stickerLog = new LRUCache<string, number[]>({
  max: 4096,
  ttl: SPAM_WINDOW_MS,
});
const seenStickers = new LRUCache<string, true>({ max: 4096, ttl: 60_000 });
const pendingRemovals = new Set<string>();

function recordSticker(senderKey: string): number {
  const now = performance.now();
  const timestamps = stickerLog.get(senderKey) ?? [];
  const recent = timestamps.slice(-3).filter((time) => now - time < SPAM_WINDOW_MS);
  recent.push(now);
  stickerLog.set(senderKey, recent);
  return recent.length;
}

export async function handleMessage(
  sock: WASocket,
  msg: WAMessage,
  getGroupMetadata: (jid: string) => Promise<GroupMetadata | undefined> = sock.groupMetadata,
  type: MessageUpsertType = "notify",
): Promise<void> {
  try {
    const { remoteJid, participant, id, fromMe } = msg.key;
    if (!remoteJid?.endsWith("@g.us") || !participant || !id) return;
    if (!stickerModerationEnabled || (TARGET_GROUP_JID && remoteJid !== TARGET_GROUP_JID)) {
      return;
    }
    if (isGroupStatusMessage(msg) || !normalizeMessageContent(msg.message)?.stickerMessage) return;

    if (type === "append") {
      const sentAt = toNumber(msg.messageTimestamp) * 1000;
      const isRecent = Math.abs(Date.now() - sentAt) < CATCH_UP_WINDOW_MS;
      if (!isRecent) return;
    }

    if (!TARGET_GROUP_JID && (await getGroupMetadata(remoteJid))?.subject !== TARGET_GROUP_NAME) {
      return;
    }

    const senderKey = `${remoteJid}/${participant}`;
    const messageKey = `${senderKey}/${id}`;
    if (seenStickers.has(messageKey)) return;

    seenStickers.set(messageKey, true);
    try {
      await sock.sendMessage(remoteJid, { delete: msg.key });
    } catch (error) {
      seenStickers.delete(messageKey);
      throw error;
    }

    // Catch-up deliveries can arrive all at once and must not count as spam.
    if (type === "append" || pendingRemovals.has(senderKey)) return;
    const count = recordSticker(senderKey);
    if (count === 3) {
      await sock.sendMessage(remoteJid, {
        text: `⚠️ @${participant.split("@")[0]} stop sending stickers or you will be removed.`,
        mentions: [participant],
      });
      console.log("Warned a participant for sticker spam");
    } else if (count > 3 && !fromMe) {
      stickerLog.delete(senderKey);
      pendingRemovals.add(senderKey);
      try {
        const [result] = await sock.groupParticipantsUpdate(remoteJid, [participant], "remove");
        if (result?.status === "200") {
          console.log("Removed a participant for sticker spam");
        } else {
          console.warn("WhatsApp did not confirm sticker-spam removal:", result?.status);
        }
      } finally {
        pendingRemovals.delete(senderKey);
      }
    }
  } catch (error) {
    console.error("Error handling sticker:", error instanceof Error ? error.message : error);
  }
}
