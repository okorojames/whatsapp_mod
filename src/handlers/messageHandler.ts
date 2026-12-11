import type { GroupMetadata, WASocket, WAMessage } from "@whiskeysockets/baileys";
import { LRUCache } from "lru-cache";

const TARGET_GROUP_JID = process.env.GROUP_JID?.trim();
const TARGET_GROUP_NAME = process.env.GROUP_NAME?.trim();
const SPAM_WINDOW_MS = 8_000;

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
): Promise<void> {
  try {
    const { remoteJid, participant, id, fromMe } = msg.key;
    if (!msg.message?.stickerMessage || !remoteJid?.endsWith("@g.us") || !participant || !id) {
      return;
    }
    if (TARGET_GROUP_JID ? remoteJid !== TARGET_GROUP_JID : !TARGET_GROUP_NAME) return;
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

    if (pendingRemovals.has(senderKey)) return;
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
