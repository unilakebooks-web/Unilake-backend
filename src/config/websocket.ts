// Limits for the live progress connection (websocket/wsServer.ts).
//
// The page only listens: it never sends anything, so every limit here is
// generous for a real visitor and tight for anyone abusing the connection.

// Nothing is ever received from the page, so a tiny message size is plenty.
export const WS_MAX_PAYLOAD_BYTES = 1024;

// A page that sends more than this many messages in the window is closed.
export const WS_MAX_MESSAGES = 5;
export const WS_MESSAGE_WINDOW_MS = 10 * 1000;

// A parent with a few tabs open is fine; a fourth is not. Each is a live socket.
export const WS_MAX_PER_SESSION = 3;
export const WS_MAX_TOTAL = 200;

// Per visitor address (only when WS_LIMIT_IP is "on"): connection attempts
// in a rolling window, counted before the database is asked anything.
// One open page retries about six times in its first minute if the connection
// keeps failing, and several phones can share an address. A refused page still
// shows progress by asking the server every few seconds.
export const WS_MAX_ATTEMPTS_PER_ADDRESS = 30;
export const WS_ATTEMPT_WINDOW_MS = 60 * 1000;

// Dead connections (closed laptops, lost networks) are dropped when they stop answering.
export const WS_PING_INTERVAL_MS = 30 * 1000;
export const WS_PONG_DEADLINE_MS = 60 * 1000;

// Close code for "this connection breaks the rules".
export const WS_POLICY_VIOLATION = 1008;
