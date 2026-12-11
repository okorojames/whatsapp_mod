import "dotenv/config";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { basicAuth } from "hono/basic-auth";
import { getPairingQrSvg, getSocket, startBot } from "./whatsapp";

const app = new Hono();
const PORT = Number(process.env.PORT) || 4810;
const qrPassword = process.env.QR_PASSWORD?.trim();

app.get("/health", (c) => {
  const state = getSocket()?.status === "open" ? "connected" : "disconnected";
  c.header("Cache-Control", "no-store");
  return c.json({ status: "ok", whatsapp: state });
});

if (qrPassword) {
  app.use("/qr", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
  });
  app.get(
    "/qr",
    basicAuth({ username: "bot", password: qrPassword, realm: "WhatsApp pairing" }),
    async (c) => {
      const svg = await getPairingQrSvg();
      const content = svg
        ? `<h2>Scan with WhatsApp</h2>${svg}`
        : "<p>No active pairing QR. If pairing timed out, restart the bot.</p>";
      return c.html(
        `<html><body style="display:flex;justify-content:center;align-items:center;height:100vh;flex-direction:column;font-family:sans-serif">${content}</body></html>`,
      );
    },
  );
}

serve({
  fetch: app.fetch,
  port: PORT,
});

console.log(`Hono server running on port ${PORT}`);
void startBot(qrPassword ? "web" : "terminal").catch((error: unknown) => {
  console.error("WhatsApp startup stopped:", error instanceof Error ? error.message : error);
});
