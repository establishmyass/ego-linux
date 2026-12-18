import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { CdpConnection } from "../src/cdp.js";
import { parseOrigins, requestBrowser, startBrowserService, validateRequest } from "../src/browser-service.js";

test("private requests reject protocol, code, storage and profile overrides", () => {
  for (const action of ["evaluate", "cdp", "cookies", "fetch", "download", "__proto__", "constructor"]) {
    assert.throws(() => validateRequest({ action }));
  }
  for (const value of [null, [], { action: "snapshot", profile: "pi" },
    { action: "navigate", url: 123 }, { action: "click", ref: "button" },
    { action: "press", key: "F12" }, { action: "press", key: "Control+L" },
    { action: "fill", ref: "@1", value: "x".repeat(4097) }]) {
    assert.throws(() => validateRequest(value));
  }
  assert.deepEqual(validateRequest({ action: "fill", ref: "@1", value: "$(not code)" }),
    { action: "fill", ref: "@1", value: "$(not code)" });
  for (const origins of [[], ["file:///tmp"], ["https://user:pass@example.com"], ["https://example.com/path"]]) {
    assert.throws(() => parseOrigins(origins));
  }
  assert.deepEqual([...parseOrigins(["https://example.com/", "https://example.com"])], ["https://example.com"]);
});

test("CDP pipe handles split UTF-8 frames, multiple replies and EOF", async () => {
  const read = new PassThrough();
  const write = new PassThrough();
  const conn = CdpConnection.fromPipe(read, write);
  const outgoing = [];
  write.on("data", (chunk) => outgoing.push(chunk.toString()));
  const first = conn.send("Browser.getVersion");
  const second = conn.send("Browser.getVersion");
  const frames = Buffer.from('{"id":1,"result":{"value":"é"}}\0{"id":2,"result":{"value":2}}\0');
  const split = frames.indexOf(Buffer.from("é")) + 1;
  read.write(frames.subarray(0, split));
  read.write(frames.subarray(split));
  assert.deepEqual(await first, { value: "é" });
  assert.deepEqual(await second, { value: 2 });
  assert.ok(outgoing.every((message) => message.endsWith("\0")));
  const pending = conn.send("Browser.getVersion");
  read.destroy();
  await assert.rejects(pending, /closed/);
  conn.close();
  await assert.rejects(conn.send("Browser.getVersion"), /closed/);
});

function raw(socketPath, payload, extra = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: "POST", path: "/", headers: { "content-type": "application/json", ...extra } }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ code: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

test("real private browser uses cookies without returning them and persists through restart", { timeout: 90000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "ego-private-test-"));
  process.env.EGO_LINUX_HOME = join(home, "data");
  const canary = "COOKIE_SECRET_MUST_NOT_LEAVE_BROWSER_59383";
  let blockedVisits = 0;
  const blocked = createServer((_req, res) => { blockedVisits++; res.end("unapproved"); });
  await new Promise((resolve) => blocked.listen(0, "127.0.0.1", resolve));
  const forbidden = `http://127.0.0.1:${blocked.address().port}`;
  const site = createServer((req, res) => {
    if (req.url === "/redirect") { res.writeHead(302, { location: forbidden }); res.end(); return; }
    if (req.url === "/login") res.setHeader("set-cookie", `session=${canary}; HttpOnly; Path=/; Max-Age=3600`);
    const signedIn = (req.headers.cookie || "").includes(canary);
    res.setHeader("content-type", "text/html");
    res.end(`<h1>${signedIn ? "Signed in" : "Guest"}</h1><label>Name <input id="name"></label>
      <button onclick="document.querySelector('h1').textContent=document.querySelector('input').value">Apply</button>
      <a href="javascript:document.body.textContent=document.cookie">Script link</a>
      <a href="${forbidden}">Forbidden</a>`);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  const socketPath = join(home, "browser.sock");
  let service;
  const call = (action, args = {}) => requestBrowser(socketPath, { action, ...args });
  const observe = async (expected) => {
    const end = Date.now() + 5000;
    let snapshot;
    do {
      snapshot = await call("snapshot");
      assert.ok(!JSON.stringify(snapshot).includes(canary));
      if (snapshot.content.includes(expected)) return snapshot.content;
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < end);
    assert.fail(`missing ${expected}: ${snapshot.content}`);
  };
  try {
    service = await startBrowserService({ profileId: "codex", socketPath, origins: [origin] });
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
    assert.deepEqual(await call("status"), { profile: "codex", ready: true });
    for (const payload of [{ action: "cookies" }, { action: "cdp", method: "Storage.getCookies" },
      { action: "evaluate", code: "document.cookie" }, { action: "status", profile: "pi" },
      { action: "navigate", url: "file:///etc/passwd" }, { action: "navigate", url: "chrome://version" },
      { action: "navigate", url: "javascript:alert(document.cookie)" }, { action: "navigate", url: forbidden }]) {
      const response = await raw(socketPath, payload);
      assert.equal(response.code, 400);
      assert.ok(!response.body.includes(canary));
    }
    assert.equal((await raw(socketPath, { action: "status" }, { origin })).code, 403);
    assert.equal((await raw(socketPath, { action: "fill", ref: "@1", value: "x".repeat(20000) })).code, 400);
    await call("navigate", { url: `${origin}/login` });
    await observe("Guest");
    await call("navigate", { url: origin });
    let tree = await observe("Signed in");
    const nameRef = tree.match(/textbox "Name" \[ref=(\d+)/)?.[1];
    assert.ok(nameRef, tree);
    await call("fill", { ref: `@${nameRef}`, value: "Updated" });
    tree = await observe("Updated");
    const buttonRef = tree.match(/button "Apply" \[ref=(\d+)/)?.[1];
    assert.ok(buttonRef, tree);
    await call("click", { ref: `@${buttonRef}` });
    await observe('heading "Updated"');
    tree = await call("snapshot");
    const scriptRef = tree.content.match(/link "Script link" \[ref=(\d+)/)?.[1];
    await assert.rejects(call("click", { ref: `@${scriptRef}` }));
    const png = await call("screenshot");
    assert.equal(Buffer.from(png.data, "base64").subarray(1, 4).toString(), "PNG");
    await call("navigate", { url: `${origin}/redirect` }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(blockedVisits, 0, "redirect reached unapproved origin");
    await service.close();
    service = null;
    service = await startBrowserService({ profileId: "codex", socketPath, origins: [origin] });
    await call("navigate", { url: origin });
    await observe("Signed in");
    await service.close();
    service = null;
    service = await startBrowserService({ profileId: "pi", socketPath, origins: [origin] });
    await call("navigate", { url: origin });
    await observe("Guest");
  } finally {
    await service?.close();
    await Promise.all([new Promise((resolve) => site.close(resolve)), new Promise((resolve) => blocked.close(resolve))]);
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
