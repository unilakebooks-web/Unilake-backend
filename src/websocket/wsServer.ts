import type { Duplex } from "stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage, Server } from "http";
import { logger } from "../lib/logger.js";
import { getOrderSessionId } from "../services/session.service.js";
import { sendToLocalRoom } from "./event.js";
import { startSessionEventBridge } from "./crossInstance.js";
import { getRoomSize, getTotalConnections, joinRoom, leaveRoom } from "./rooms.js";
import { config } from "../config/env.js";
import { isAllowedOrigin } from "../utils/corsOrigin.js";
import { visitorAddress } from "../utils/clientAddress.js";
import { countShared } from "../utils/sharedThrottle.js";
import {
  WS_ATTEMPT_WINDOW_MS,
  WS_MAX_ATTEMPTS_PER_ADDRESS,
  WS_MAX_MESSAGES,
  WS_MAX_PAYLOAD_BYTES,
  WS_MAX_PER_SESSION,
  WS_MAX_TOTAL,
  WS_MESSAGE_WINDOW_MS,
  WS_PING_INTERVAL_MS,
  WS_POLICY_VIOLATION,
  WS_PONG_DEADLINE_MS,
} from "../config/websocket.js";

// Upgrade attempts per visitor address, kept in memory. Only used while Redis is unavailable: the shared count
// (utils/sharedThrottle.ts) is the one that holds across server instances. Emptied by the sweep in setupWebSocket.
const attemptsByAddress = new Map<string, number[]>();

// Counts one attempt and says whether the address is over its allowance.
function tooManyAttempts(address: string, now: number): boolean {
  const recent = (attemptsByAddress.get(address) ?? []).filter(
    (time) => now - time < WS_ATTEMPT_WINDOW_MS
  );
  recent.push(now);
  attemptsByAddress.set(address, recent);
  return recent.length > WS_MAX_ATTEMPTS_PER_ADDRESS;
}

export function resetWebSocketLimits() {
  attemptsByAddress.clear();
}


export function setupWebSocket(httpServer: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });

  // Answers a refused attempt before the upgrade, so no socket is created.
  const refuse = (socket: Duplex, status: string) => {
    socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
    socket.destroy();
  };

  // Checked before and after the session lookup: attempts arriving together all
  // pass the first check, so the second one keeps the caps exact.
  const overCaps = (sessionId: string) =>
    getTotalConnections() >= WS_MAX_TOTAL ||
    getRoomSize(sessionId) >= WS_MAX_PER_SESSION;

  // Every ping interval: drop connections that stopped answering, and forget
  // addresses with no recent attempts.
  const lastSeen = new WeakMap<WebSocket, number>();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const client of wss.clients) {
      if (now - (lastSeen.get(client) ?? now) >= WS_PONG_DEADLINE_MS) {
        client.terminate();
        continue;
      }
      client.ping();
    }
    for (const [address, times] of attemptsByAddress) {
      if (times.every((time) => now - time >= WS_ATTEMPT_WINDOW_MS)) {
        attemptsByAddress.delete(address);
      }
    }
  }, WS_PING_INTERVAL_MS);
  sweep.unref();
  wss.on("close", () => clearInterval(sweep));

  // Events for this session's room that were produced on another server instance.
  const stopBridge = startSessionEventBridge(sendToLocalRoom);
  wss.on("close", stopBridge);

  const onUpgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // A socket that errors during the upgrade (a reset) must not crash the server.
    socket.on("error", (err) => {
      logger.warn({ err }, "WebSocket upgrade socket error");
    });

    // Browsers always send Origin on a websocket, so a page on another address is
    // refused. Callers without one (scripts, tests) are not browser pages and pass.
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin, config.nodeEnv)) {
      refuse(socket, "403 Forbidden");
      return;
    }

    if (config.wsLimitIpEnabled) {
      const address = visitorAddress(req);
      if (address) {
        // Counted in Redis so every server instance shares the allowance; in memory when Redis is unavailable.
        const shared = await countShared(
          `ws-attempts:${address}`,
          WS_ATTEMPT_WINDOW_MS / 1000
        );
        const over =
          shared !== null
            ? shared > WS_MAX_ATTEMPTS_PER_ADDRESS
            : tooManyAttempts(address, Date.now());
        if (over) {
          refuse(socket, "429 Too Many Requests");
          return;
        }
      }
    }

    // The progress socket lives at the root path only. The target is split by hand
    // because an odd one (a double slash, an absolute address) makes the URL parser
    // throw, and a throw here would otherwise take the whole server down.
    const target = req.url ?? "";
    const queryStart = target.indexOf("?");
    const path = queryStart === -1 ? target : target.slice(0, queryStart);
    if (path !== "/") {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const query = new URLSearchParams(queryStart === -1 ? "" : target.slice(queryStart + 1));
    const sessionId = query.get("sessionId");
    const token = query.get("token");

    if (!sessionId || !token) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    if (overCaps(sessionId)) {
      refuse(socket, "429 Too Many Requests");
      return;
    }

    let session;
    try {
      session = await getOrderSessionId(sessionId);
    } catch (error: any) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      logger.error("Coundn't find any session")
      return;
    }

    if (session.wsRoomToken !== token) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      logger.error("Token you gave does not match the token in the DB")
      return;
    }


    if (session.isExpired) {
      socket.write("HTTP/1.1 410 Gone\r\n\r\n");
      socket.destroy();
      logger.error("session is expired try again with the new session")
      return;
    }

    if (overCaps(sessionId)) {
      refuse(socket, "429 Too Many Requests");
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req, sessionId);
    });
  };

  // No failure inside the handler may escape as an unhandled rejection, which
  // would stop the process.
  httpServer.on("upgrade", (req, socket, head) => {
    onUpgrade(req, socket, head).catch((err) => {
      logger.warn({ err }, "WebSocket upgrade failed");
      socket.destroy();
    });
  });

  wss.on("connection", (ws: WebSocket, req : any, sessionId: string) => {
    joinRoom(sessionId, ws);
    lastSeen.set(ws, Date.now());
    ws.on("pong", () => lastSeen.set(ws, Date.now()));

    // The page never sends anything: messages are ignored, and a flood is closed.
    let messageTimes: number[] = [];
    ws.on("message", () => {
      const now = Date.now();
      messageTimes = messageTimes.filter((time) => now - time < WS_MESSAGE_WINDOW_MS);
      messageTimes.push(now);
      if (messageTimes.length > WS_MAX_MESSAGES) {
        ws.close(WS_POLICY_VIOLATION, "Too many messages");
      }
    });
    logger.info({ sessionId }, "WS connection joined room");

    ws.on("close", () => {
      leaveRoom(sessionId, ws);
      logger.info({ sessionId }, "WS connection left room");
    });

    ws.on("error", (err) => {
      logger.error({ sessionId, err }, "WebSocket connection error");
    });
  });

  wss.on('error', (err) => {
    logger.error({ err }, 'WebSocketServer error');
  });

  return wss;
}
