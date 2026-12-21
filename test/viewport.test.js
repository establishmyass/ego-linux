import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { InternalCdp } from "../src/cdp.js";
import { chromiumBinary, closeBrowser, ensureBrowser } from "../src/chromium.js";
import { installEgoLinuxBridge } from "../src/native.js";

const buttons = (count, name) =>
  Array.from({ length: count }, (_, index) =>
    `<button style="position:absolute;left:${index % 2 ? 900 : 20}px;top:${index * 50}px">${name} ${index}</button>`,
  ).join("");

test("a viewport snapshot lists what a scaled screen shows", { timeout: 60_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "ego-linux-viewport-"));
  const binary = chromiumBinary();
  const scaled = join(home, "chromium-150-percent");
  await writeFile(scaled, `#!/bin/sh\nexec '${binary}' --force-device-scale-factor=1.5 "$@"\n`);
  await chmod(scaled, 0o755);
  process.env.EGO_LINUX_HOME = home;
  process.env.EGO_BROWSER_STATE_DIR = home;
  process.env.EGO_LINUX_HEADLESS = "1";
  process.env.EGO_LINUX_CHROMIUM = scaled;
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><body style="margin:0;height:3000px">${buttons(40, "Item")}`);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  let bridge;

  try {
    bridge = await installEgoLinuxBridge({ headless: true, target: {} });
    const { ego } = bridge;
    ego.useTaskSpace((await ego.createTaskSpace("viewport")).id);
    const { targetId } = await ego.createTab(`http://127.0.0.1:${server.address().port}/`);
    const cdp = new InternalCdp((await ensureBrowser("Default", { headless: true })).internal);
    const session = await cdp.attach(targetId);
    const evaluate = async (expression) =>
      (await cdp.send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        session,
      )).result.value;
    const settle = (scrollY) => evaluate(`new Promise((done) => {
      const ready = () => { scrollTo(0, ${scrollY}); requestAnimationFrame(() => requestAnimationFrame(() => done())); };
      if (document.readyState === "complete") ready(); else addEventListener("load", ready);
    })`);
    // What the page itself considers on screen, scrollbars excluded.
    const onScreen = () => evaluate(`[...document.querySelectorAll("button")].filter((button) => {
      const box = button.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      return box.bottom > 0 && box.top < clientHeight && box.right > 0 && box.left < clientWidth;
    }).map((button) => button.textContent)`);
    const listed = async () => {
      const { refs } = await ego.snapshot({ scope: "only_within_viewport" });
      return refs.filter((ref) => ref.role === "button").map((ref) => ref.name);
    };

    for (const scrollY of [0, 700]) {
      await t.test(`scrolled to ${scrollY}`, async () => {
        await settle(scrollY);
        const expected = await onScreen();
        assert.ok(expected.length > 10 && expected.length < 40, String(expected.length));
        assert.deepEqual(await listed(), expected);
      });
    }

    await t.test("while the page emulates another scale", async () => {
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width: 1280, height: 800, deviceScaleFactor: 3, mobile: false },
        session,
      );
      await settle(700);
      assert.equal(await evaluate("devicePixelRatio"), 3);
      const expected = await onScreen();
      assert.ok(expected.length > 10 && expected.length < 40, String(expected.length));
      assert.deepEqual(await listed(), expected);
    });
  } finally {
    bridge?.dispose();
    await closeBrowser("Default");
    await new Promise((done) => server.close(done));
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
