import { spawn } from "node:child_process";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { once } from "node:events";

import { chromiumBinary, createProfile, resolveProfile } from "./chromium.js";
import { CdpConnection, InternalCdp } from "./cdp.js";
import { buildSnapshot, collectAccessibility } from "./snapshot.js";

const FIELDS = {
  status: [], snapshot: [], screenshot: [],
  navigate: ["url"], click: ["ref"], fill: ["ref", "value"], press: ["key"],
};
const KEYS = { Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38,
  ArrowLeft: 37, ArrowRight: 39, Backspace: 8, Delete: 46 };
const MAX_REQUEST = 16 * 1024;

export function validateRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !Object.hasOwn(FIELDS, value.action)) throw new Error("Unknown browser action");
  const fields = FIELDS[value.action];
  if (Object.keys(value).some((key) => key !== "action" && !fields.includes(key)) ||
      fields.some((key) => typeof value[key] !== "string")) {
    throw new Error("Invalid browser arguments");
  }
  if (fields.includes("ref") && !/^@[1-9]\d{0,5}$/.test(value.ref)) {
    throw new Error("Use a reference from the latest snapshot, such as @1");
  }
  if (value.action === "fill" && value.value.length > 4096) throw new Error("Value too long");
  if (value.action === "press" && !Object.hasOwn(KEYS, value.key)) throw new Error("Key not allowed");
  return value;
}

export function parseOrigins(origins) {
  if (!Array.isArray(origins) || !origins.length) throw new Error("Approved origins are required");
  return new Set(origins.map((origin) => {
    const url = new URL(origin);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) throw new Error("Expected an HTTP(S) origin");
    return url.origin;
  }));
}

function allowedUrl(value, origins) {
  try {
    const url = new URL(value);
    return !url.username && !url.password && origins.has(url.origin) &&
      ["https:", "http:"].includes(url.protocol);
  } catch { return false; }
}

// This process owns Chromium and never executes client-supplied code.
export async function startBrowserService({ profileId, socketPath, origins }) {
  const approved = parseOrigins(origins);
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(profileId || "")) throw new Error("Invalid private profile id");
  if (!socketPath?.startsWith("/")) throw new Error("An absolute socket path is required");
  if (await lstat(socketPath).then(() => true, (error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  })) throw new Error("Socket path already exists; stop the old service first");
  createProfile(profileId);
  const profile = resolveProfile(profileId);
  await mkdir(profile.chromeDir, { recursive: true, mode: 0o700 });
  const child = spawn(chromiumBinary(), [
    `--user-data-dir=${profile.chromeDir}`, "--remote-debugging-pipe", "--headless=new",
    "--no-startup-window", "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-sync", "--disable-background-networking",
    "--disable-breakpad", "--disable-crash-reporter", "--window-size=1280,900",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  const cdp = CdpConnection.fromPipe(child.stdio[4], child.stdio[3]);
  child.on("error", () => cdp.close());
  const internal = new InternalCdp(cdp);
  let server;
  let closing;
  const close = () => closing ??= (async () => {
    if (server?.listening) {
      const stopped = new Promise((resolve) => server.close(resolve));
      server.closeIdleConnections();
      await stopped;
    }
    await cdp.send("Browser.close", {}, undefined, 5000).catch(() => {});
    let forced = false;
    const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 5000);
    await exited;
    clearTimeout(timer);
    cdp.close();
    if (forced || child.exitCode !== 0) throw new Error("Chromium stopped uncleanly; profile needs recovery");
  })();
  try {
    await cdp.send("Browser.getVersion", {}, undefined, 10000);
    await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const sessionId = await internal.attach(targetId);
    const send = (method, params = {}) => cdp.send(method, params, sessionId);
    let refs = new Map();
    cdp.onMessage((_raw, event) => {
      if (event?.sessionId === sessionId && event.method === "Fetch.requestPaused") {
        const { requestId, request: incoming } = event.params;
        const method = allowedUrl(incoming.url, approved) ? "Fetch.continueRequest" : "Fetch.failRequest";
        void send(method, { requestId, ...(method === "Fetch.failRequest" ? { errorReason: "BlockedByClient" } : {}) })
          .catch(() => {});
      }
      if (event?.method === "Target.targetCreated" && event.params.targetInfo.type === "page" &&
          event.params.targetInfo.targetId !== targetId) {
        void cdp.send("Target.closeTarget", { targetId: event.params.targetInfo.targetId }).catch(() => {});
      }
      if (event?.sessionId === sessionId && event.method === "Page.frameNavigated") refs.clear();
      if (event?.sessionId === sessionId && event.method === "Page.javascriptDialogOpening") {
        void send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
      }
    });
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    await send("Page.enable");
    await send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }] });
    const snapshot = async () => {
      const tree = await collectAccessibility(internal, targetId);
      try {
        const result = buildSnapshot(tree, {}, { includeStableLocator: false });
        refs = new Map(result.refs.map((ref) => [`@${ref.refId}`, ref]));
        return { content: result.content };
      } finally {
        for (const attached of tree.attached) await internal.detach(attached);
      }
    };
    const act = async (input) => {
      const value = validateRequest(input);
      if (value.action === "status") return { profile: profileId, ready: !cdp.closed };
      if (value.action === "snapshot") return snapshot();
      if (value.action === "screenshot") {
        const { data } = await send("Page.captureScreenshot", { format: "png" });
        return { mimeType: "image/png", data };
      }
      if (value.action === "navigate") {
        if (!allowedUrl(value.url, approved)) throw new Error("Origin is not approved");
        refs.clear();
        const result = await send("Page.navigate", { url: value.url });
        if (result.errorText) throw new Error("Navigation failed");
        return { ok: true };
      }
      if (value.action === "press") {
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: value.key,
          windowsVirtualKeyCode: KEYS[value.key], ...(value.key === "Enter" ? { text: "\r" } : {}) });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: value.key, windowsVirtualKeyCode: KEYS[value.key] });
        refs.clear();
        return { ok: true };
      }
      const ref = refs.get(value.ref);
      if (!ref) throw new Error("Reference expired; take a new snapshot");
      // Only nodes in the main document are actionable in this first version.
      const { frameTree } = await send("Page.getFrameTree");
      if (ref.frameId && ref.frameId !== frameTree.frame.id) throw new Error("Frame actions are not supported yet");
      const { object } = await send("DOM.resolveNode", { backendNodeId: ref.backendNodeId });
      if (!object.objectId) throw new Error("Element is no longer available");
      try {
        const { result, exceptionDetails } = await send("Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: `function(fill) {
            if (!this.isConnected || this.disabled || this.readOnly) return false;
            if (fill && !((this instanceof HTMLInputElement &&
                ['text','password','email','search','tel','url','number'].includes(this.type)) ||
                this instanceof HTMLTextAreaElement)) return false;
            const link = this.closest('a[href]');
            if (link && !/^https?:$/.test(new URL(link.href).protocol)) return false;
            this.scrollIntoView({block:'center'});
            if (fill) { this.focus(); this.select(); }
            const r = this.getBoundingClientRect();
            return r.width && r.height ? {x:r.x+r.width/2,y:r.y+r.height/2} : false;
          }`,
          arguments: [{ value: value.action === "fill" }], returnByValue: true,
        });
        if (exceptionDetails || !result.value) throw new Error("Element cannot receive this action");
        if (value.action === "fill") {
          await send("Input.insertText", { text: value.value });
        } else {
          const { x, y } = result.value;
          await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
          await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
        }
      } finally {
        refs.clear();
        await send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {});
      }
      return { ok: true };
    };
    let busy = false;
    server = createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      if (req.method !== "POST" || req.url !== "/" || req.headers.origin ||
          req.headers["content-type"] !== "application/json") {
        res.writeHead(403).end('{"error":"Request not allowed"}'); return;
      }
      if (busy || closing) { res.writeHead(503).end('{"error":"Browser is busy or closing"}'); return; }
      busy = true;
      const timer = setTimeout(() => req.destroy(), 5000);
      try {
        let size = 0;
        const chunks = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_REQUEST) throw new Error("Request too large");
          chunks.push(chunk);
        }
        clearTimeout(timer);
        const result = await act(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.end(JSON.stringify(result));
      } catch {
        // Browser errors may contain page data or secrets; expose a fixed error.
        res.writeHead(400).end('{"error":"Action rejected or failed; check arguments and take a fresh snapshot"}');
      } finally {
        clearTimeout(timer);
        busy = false;
      }
    });
    server.requestTimeout = 10000;
    server.headersTimeout = 5000;
    server.maxConnections = 16;
    server.listen(socketPath);
    await once(server, "listening");
    await chmod(socketPath, 0o600);
    child.once("exit", () => { void close().catch(() => {}); });
    return { close, closed: exited };
  } catch (error) {
    await close();
    throw error;
  }
}

export function requestBrowser(socketPath, value) {
  validateRequest(value);
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > MAX_REQUEST) throw new Error("Request too large");
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: "/", method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) { req.destroy(new Error("Response too large")); return; }
        chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (res.statusCode !== 200) throw new Error(result.error || "Browser request failed");
          resolve(result);
        } catch (error) { reject(error); }
      });
    });
    req.setTimeout(30000, () => req.destroy(new Error("Browser request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

export async function runPrivateCli(command, args) {
  const flags = {};
  while (args[0]?.startsWith("--")) {
    const name = args.shift().slice(2);
    if (!["profile", "socket", "origins"].includes(name) || Object.hasOwn(flags, name) || !args[0]) {
      throw new Error("Invalid private browser option");
    }
    flags[name] = args.shift();
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(flags.profile || "")) throw new Error("--profile is required");
  if (command === "serve") {
    if (args.length || !flags.socket || !flags.origins) throw new Error("serve requires --socket and --origins");
    process.umask(0o077);
    const service = await startBrowserService({ profileId: flags.profile,
      socketPath: flags.socket, origins: flags.origins.split(",") });
    const stop = () => { void service.close().catch(() => {}); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    await service.closed;
    await service.close();
    return 0;
  }
  if (flags.origins) throw new Error("Only the service operator can set approved origins");
  const [action, ...values] = args;
  if (!Object.hasOwn(FIELDS, action) || values.length !== FIELDS[action].length) throw new Error("Invalid remote action arguments");
  const payload = { action, ...Object.fromEntries(FIELDS[action].map((key, index) => [key, values[index]])) };
  const socket = flags.socket ?? join(process.env.EGO_BROWSER_SERVICE_DIR || "/run/ego-browser", flags.profile, "browser.sock");
  const result = await requestBrowser(socket, payload);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}
