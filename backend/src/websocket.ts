import { IncomingMessage, Server } from "node:http";
import cookie from "cookie";
import cookieSignature from "cookie-signature";
import { Store, SessionData } from "express-session";
import { Pool } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import { config } from "./config";
import { pool as defaultPool } from "./db";
import { seatSnapshot } from "./domain";

type Subscriber = {
  subscribe(channel: string, listener: (message: string) => void): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
};

export function attachSeatWebSockets(
  server: Server,
  subscribers: Subscriber,
  sessionStore: Store,
  db: Pool = defaultPool,
): WebSocketServer {
  const websocketServer = new WebSocketServer({ noServer: true });
  const clientsByEvent = new Map<number, Set<WebSocket>>();
  const subscriptionsByEvent = new Map<number, Promise<void>>();

  server.on("upgrade", (request, socket, head) => {
    void (async () => {
      const match = /^\/ws\/events\/(\d+)\/seats\/$/.exec(new URL(request.url ?? "/", "http://localhost").pathname);
      if (!match) return socket.destroy();
      const origin = request.headers.origin;
      if (origin && new URL(origin).host !== request.headers.host) return socket.destroy();
      const parsed = cookie.parse(request.headers.cookie ?? "");
      const signedCookie = parsed["ticketing.sid"];
      const sessionId = signedCookie?.startsWith("s:")
        ? cookieSignature.unsign(signedCookie.slice(2), config.sessionSecret)
        : false;
      if (!sessionId) return socket.destroy();
      const sessionData = await new Promise<SessionData | null>((resolve, reject) => {
        sessionStore.get(sessionId, (error, data) => error ? reject(error) : resolve(data ?? null));
      }).catch(() => null);
      const userId = Number(sessionData?.userId);
      if (!Number.isSafeInteger(userId) || userId < 1) return socket.destroy();
      const eventId = Number(match[1]);
      const { rows } = await db.query(
        `SELECT e.organizer_id,u.role FROM backend_events e
           JOIN backend_users u ON u.id=$2 WHERE e.id=$1`,
        [eventId, userId],
      );
      if (!rows.length || (rows[0].role === "organizer" && Number(rows[0].organizer_id) !== userId)) {
        return socket.destroy();
      }
      websocketServer.handleUpgrade(request, socket, head, (client) => {
        websocketServer.emit("connection", client, request, eventId);
      });
    })().catch(() => socket.destroy());
  });

  websocketServer.on("connection", (client: WebSocket, _request: IncomingMessage, eventId: number) => {
    let eventClients = clientsByEvent.get(eventId);
    if (!eventClients) {
      eventClients = new Set<WebSocket>();
      clientsByEvent.set(eventId, eventClients);
      const channel = `ticketing:event:${eventId}:seats`;
      subscriptionsByEvent.set(eventId, subscribers.subscribe(channel, (message) => {
        const active = clientsByEvent.get(eventId);
        if (!active) return;
        for (const ws of active) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "seat_update", ...JSON.parse(message) }));
          }
        }
      }).then(() => undefined));
    }
    eventClients.add(client);

    void (async () => {
      await subscriptionsByEvent.get(eventId);
      const snapshot = await seatSnapshot(eventId);
      if (snapshot && client.readyState === WebSocket.OPEN) client.send(JSON.stringify(snapshot));
    })().catch(() => client.close(1011, "Could not subscribe or load seat snapshot"));

    client.on("message", (raw) => {
      try {
        if (JSON.parse(raw.toString()).type === "resync") {
          void seatSnapshot(eventId).then((snapshot) => {
            if (snapshot && client.readyState === WebSocket.OPEN) client.send(JSON.stringify(snapshot));
          }).catch(() => client.close(1011, "Could not load seat snapshot"));
        }
      } catch {
        client.close(1003, "Invalid message");
      }
    });
    client.on("close", () => {
      const active = clientsByEvent.get(eventId);
      active?.delete(client);
      if (active?.size === 0) {
        clientsByEvent.delete(eventId);
        subscriptionsByEvent.delete(eventId);
        void subscribers.unsubscribe(`ticketing:event:${eventId}:seats`).catch((error) => {
          console.error(`Could not unsubscribe event ${eventId} seat updates:`, error);
        });
      }
    });
  });
  return websocketServer;
}
