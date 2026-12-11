import { mkdir } from "node:fs/promises";
import {
  DisconnectReason,
  makeWASocket,
  useMultiFileAuthState,
  type GroupMetadata,
  type WASocket,
} from "@whiskeysockets/baileys";
import { LRUCache } from "lru-cache";
import pino from "pino";
import QRCode from "qrcode";
import qrcodeTerminal from "qrcode-terminal";
import { handleMessage, stickerModerationEnabled } from "./handlers/messageHandler";

let sock: WASocket | null = null;
let pairingQR: { value: string; svg?: Promise<string> } | undefined;

export function getSocket(): WASocket | null {
  return sock;
}

export async function getPairingQrSvg(): Promise<string | undefined> {
  const current = pairingQR;
  if (!current || sock?.status !== "connecting") return;

  current.svg ??= QRCode.toString(current.value, { type: "svg" });
  const svg = await current.svg;
  if (current === pairingQR && sock.status === "connecting") return svg;
}

export async function startBot(
  pairingMode: "terminal" | "web" = "terminal",
): Promise<void> {
  if (!stickerModerationEnabled) {
    console.warn("Sticker moderation is disabled: set GROUP_NAME or GROUP_JID");
  }

  const authDirectory = process.env.AUTH_DIR?.trim() || "auth_info";
  await mkdir(authDirectory, { recursive: true, mode: 0o700 });
  const { state, saveCreds } = await useMultiFileAuthState(authDirectory);
  const authStatus = state.creds.me ? "saved session found" : "pairing required";
  console.log(`WhatsApp auth (${authDirectory}): ${authStatus}`);

  const groupMetadata = new LRUCache<string, GroupMetadata>({
    max: 128,
    ttl: 60_000,
    fetchMethod: (jid) => socket.groupMetadata(jid),
  });
  const getGroupMetadata = (jid: string) => groupMetadata.fetch(jid);

  const socket: WASocket = makeWASocket({
    auth: state,
    autoConnect: false,
    logger: pino({ level: "warn" }),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    cachedGroupMetadata: getGroupMetadata,
  });
  sock = socket;

  socket.ev.on("creds.update", () => {
    void saveCreds().catch((error: unknown) => {
      console.error(
        "Could not save WhatsApp credentials:",
        error instanceof Error ? error.message : error,
      );
    });
  });

  socket.ev.on("groups.update", (groups) => {
    for (const { id } of groups) {
      if (id) groupMetadata.delete(id);
    }
  });
  socket.ev.on("group-participants.update", ({ id }) => {
    groupMetadata.delete(id);
  });

  socket.ev.on("messages.upsert", async ({ messages, type }) => {
    for (const msg of messages) {
      // Baileys can deliver queued messages before its post-login setup finishes.
      if (!socket.ws.isOpen) break;
      await handleMessage(socket, msg, getGroupMetadata, type);
    }
  });

  socket.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, isNewLogin, qr } = update;
    if (connection || isNewLogin) pairingQR = undefined;

    if (qr) {
      if (pairingMode === "web") {
        pairingQR = { value: qr };
        console.log("WhatsApp pairing QR is available at /qr");
      } else if (process.stdout.isTTY) {
        console.log("Scan this QR code with WhatsApp");
        qrcodeTerminal.generate(qr, { small: true });
      } else {
        console.log("Set QR_PASSWORD to pair through /qr");
      }
    }

    if (connection === "close") {
      groupMetadata.clear();
      const error = lastDisconnect?.error;
      const statusCode = error && "output" in error ? error.output.statusCode : undefined;
      console.warn("WhatsApp connection closed:", {
        statusCode,
        error: error?.message,
      });
      if (statusCode === DisconnectReason.loggedOut) {
        console.error("WhatsApp logged out; pair the bot again");
      }
    } else if (connection === "open") {
      console.log("WhatsApp bot is ready!");
    }
  });

  await socket.connect();
}
