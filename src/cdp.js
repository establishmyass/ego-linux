/**
 * Minimal Chrome DevTools Protocol transport over a browser-level WebSocket.
 * Node 22+ ships a global WebSocket, so this has no dependencies.
 */
const DEFAULT_SEND_TIMEOUT_MS = 15000;

export class CdpConnection {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #messageHandlers = new Set();
  #closeHandlers = new Set();
  closed = false;

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => this.#onMessage(event.data));
    ws.addEventListener("close", () => this.#onClose());
    ws.addEventListener("error", () => this.#onClose());
  }

  /** Chromium's private pipe uses NUL-delimited JSON on inherited descriptors. */
  static fromPipe(readable, writable) {
    const transport = new EventTarget();
    let pending = Buffer.alloc(0);
    transport.send = (message) => writable.write(`${message}\0`);
    transport.close = () => {
      readable.destroy();
      writable.destroy();
    };
    const closed = () => transport.dispatchEvent(new Event("close"));
    readable.on("close", closed);
    readable.on("error", closed);
    writable.on("error", closed);
    readable.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      let end;
      while ((end = pending.indexOf(0)) !== -1) {
        const data = pending.subarray(0, end).toString("utf8");
        pending = pending.subarray(end + 1);
        transport.dispatchEvent(new MessageEvent("message", { data }));
      }
      if (pending.length > 32 * 1024 * 1024) {
        transport.close();
        closed();
      }
    });
    return new CdpConnection(transport);
  }

  static connect(url, { timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(url);
      } catch (error) {
        reject(error);
        return;
      }
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // The socket may already be unusable; the timeout still settles.
        }
        reject(new Error(`timed out connecting to ${url}`));
      }, timeoutMs);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve(new CdpConnection(ws));
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error(`failed to connect to ${url}`));
        },
        { once: true },
      );
    });
  }

  /** Observe every raw message (responses and events). Returns an unsubscribe. */
  onMessage(handler) {
    this.#messageHandlers.add(handler);
    return () => this.#messageHandlers.delete(handler);
  }

  onClose(handler) {
    this.#closeHandlers.add(handler);
    return () => this.#closeHandlers.delete(handler);
  }

  /**
   * Send a CDP command and resolve its `result`; rejects on protocol errors.
   * Every request carries a deadline: a session that dies mid-command must not
   * hang an internal caller forever.
   */
  send(method, params = {}, sessionId, timeoutMs = DEFAULT_SEND_TIMEOUT_MS) {
    if (this.closed) return Promise.reject(new Error("CDP connection closed"));
    const id = this.#nextId++;
    const payload = JSON.stringify({
      id,
      method,
      params,
      ...(sessionId ? { sessionId } : {}),
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP request timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, method, timer });
      try {
        this.#ws.send(payload);
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  /** Forward an already-encoded CDP message verbatim (used by ego.sendCDPMessage). */
  forward(payload) {
    this.#ws.send(payload);
  }

  close() {
    this.#onClose();
    try {
      this.#ws.close();
    } catch {
      // Already closed.
    }
  }

  #onMessage(data) {
    const text =
      typeof data === "string" ? data : Buffer.from(data).toString("utf8");
    let message = null;
    try {
      message = JSON.parse(text);
    } catch {
      // Non-JSON frames do not happen in practice; ignore them.
    }
    if (message && Object.hasOwn(message, "id")) {
      const pending = this.#pending.get(message.id);
      if (pending) {
        this.#pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) {
          const error = new Error(
            message.error.message || `${pending.method} failed`,
          );
          error.code = message.error.code;
          error.data = message.error.data;
          pending.reject(error);
        } else {
          pending.resolve(message.result ?? {});
        }
      }
    }
    for (const handler of [...this.#messageHandlers]) handler(text, message);
  }

  #onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("CDP connection closed"));
    }
    this.#pending.clear();
    for (const handler of [...this.#closeHandlers]) handler();
  }
}

/** A second connection plus session bookkeeping, kept away from the SDK stream. */
export class InternalCdp {
  #connection;
  #sessions = new Set();

  constructor(connection) {
    this.#connection = connection;
  }

  get connection() {
    return this.#connection;
  }

  send(method, params = {}, sessionId, timeoutMs) {
    return this.#connection.send(method, params, sessionId, timeoutMs);
  }

  async attach(targetId) {
    const { sessionId } = await this.#connection.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    if (!sessionId) throw new Error(`could not attach to target ${targetId}`);
    this.#sessions.add(sessionId);
    return sessionId;
  }

  async detach(sessionId) {
    if (!this.#sessions.delete(sessionId)) return;
    await this.#connection
      .send("Target.detachFromTarget", { sessionId })
      .catch(() => {});
  }

  detachAll() {
    for (const sessionId of [...this.#sessions]) void this.detach(sessionId);
  }
}
