import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { InternalCdp } from "../src/cdp.js";
import { closeBrowser, ensureBrowser, resolveProfile } from "../src/chromium.js";
import { carryLedger } from "../src/ledger.js";
import { installEgoLinuxBridge } from "../src/native.js";
import { SpaceStore } from "../src/spaces.js";

/** What the harness has on disk after some work: p2 closed, p4 released. */
const ledgerBefore = {
  browserInstanceId: "browser-host:before",
  spaceId: 7,
  nextLabel: 6,
  usedLabels: ["p1", "p2", "p3", "p4", "p5"],
  releasedLabels: ["p4"],
  initialized: true,
  userControlPending: true,
  unmanagedTargets: { "old-released": "agent", "old-user": "unknown" },
  pages: {
    p1: { targetId: "old-mail", openedBy: "agent" },
    p3: {
      targetId: "old-docs",
      openedBy: "unknown",
      refs: { nextRef: 9, refs: [{ refId: "8", backendNodeId: 4, active: true }] },
    },
    p5: { targetId: "old-failed", openedBy: "agent" },
  },
};
// The browser lists restored tabs in its own order, not in label order.
const restoredTabs = [
  { targetId: "new-user", formerIds: ["old-user"] },
  { targetId: "new-docs", formerIds: ["old-docs"] },
  { targetId: "new-released", formerIds: ["old-released"] },
  { targetId: "new-mail", formerIds: ["old-mail"] },
];
const ledgerAfter = {
  ...ledgerBefore,
  browserInstanceId: "browser-host:after",
  unmanagedTargets: { "new-released": "agent", "new-user": "unknown" },
  pages: {
    p1: { ...ledgerBefore.pages.p1, targetId: "new-mail" },
    p3: { ...ledgerBefore.pages.p3, targetId: "new-docs" },
    // Could not be restored: left for the harness to report as closed.
    p5: ledgerBefore.pages.p5,
  },
};

async function stateDir(t, files) {
  const dir = await mkdtemp(join(tmpdir(), "ego-linux-ledger-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.EGO_BROWSER_STATE_DIR = dir;
  let age = Object.keys(files).length;
  for (const [name, ledger] of Object.entries(files)) {
    const path = join(dir, name);
    await writeFile(path, typeof ledger === "string" ? ledger : JSON.stringify(ledger));
    const written = Date.now() / 1000 - 10 * age--;
    await utimes(path, written, written);
  }
  return {
    names: async () => (await readdir(dir)).sort(),
    read: async (name) => JSON.parse(await readFile(join(dir, name), "utf8")),
    mode: async (name) => (await stat(join(dir, name))).mode & 0o777,
  };
}

test("a carried ledger changes target ids and nothing else", async (t) => {
  const state = await stateDir(t, { "space-7.json": ledgerBefore });
  const carry = { spaceId: 7, instanceKey: "after", tabs: restoredTabs };
  assert.equal(carryLedger(carry), true);
  assert.deepEqual(await state.read("space-7.json"), ledgerAfter);
  assert.equal(await state.mode("space-7.json"), 0o600, "refs can name private page content");
  assert.equal(carryLedger(carry), false, "a current ledger is left alone");
});

test("a ledger that missed a restart still finds its tabs", async (t) => {
  const state = await stateDir(t, { "space-7.json": ledgerBefore });
  carryLedger({
    spaceId: 7,
    instanceKey: "after",
    tabs: restoredTabs.map((tab) => ({ ...tab, formerIds: ["missed", ...tab.formerIds] })),
  });
  assert.deepEqual(await state.read("space-7.json"), ledgerAfter);
});

test("the versioned ledger files of newer SDKs are carried too", async (t) => {
  const newer = { retainedTargets: ["old-mail"], budgetTracked: true };
  const state = await stateDir(t, {
    "space-7@browser-host-before.11.json": { ...ledgerBefore, pages: {} },
    "space-7@browser-host-before.12.json": { ...ledgerBefore, ...newer },
    "space-7@browser-host-before.13.json": '{"browserInstanceId": "half-writ',
    "space-70@browser-host-before.1.json": { ...ledgerBefore, spaceId: 70, pages: {} },
  });
  assert.equal(carryLedger({ spaceId: 7, instanceKey: "after", tabs: restoredTabs }), true);
  // That SDK imports the plain file when it has none for the new instance.
  assert.deepEqual(await state.read("space-7.json"), {
    ...ledgerAfter,
    ...newer,
    retainedTargets: ["new-mail"],
  });
});

test("a ledger already owned by this browser is updated in place", async (t) => {
  // The browser of another profile restarted; the harness's instance did not.
  const name = "space-7@browser-host-before.3.json";
  const state = await stateDir(t, { [name]: ledgerBefore });
  assert.equal(carryLedger({ spaceId: 7, instanceKey: "before", tabs: restoredTabs }), true);
  assert.deepEqual(await state.names(), [name]);
  assert.deepEqual((await state.read(name)).pages, ledgerAfter.pages);
});

test("a Space without a ledger does not get one", async (t) => {
  // The harness then treats the tabs as possibly the user's.
  const state = await stateDir(t, {});
  assert.equal(carryLedger({ spaceId: 7, instanceKey: "after", tabs: restoredTabs }), false);
  assert.deepEqual(await state.names(), []);
});

test("labels, the user's tab and the active tab outlive the browser", { timeout: 60_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "ego-linux-restart-"));
  process.env.EGO_LINUX_HOME = home;
  process.env.EGO_BROWSER_STATE_DIR = home;
  process.env.EGO_LINUX_HEADLESS = "1";
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<title>${request.url}</title>`);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const bridges = [];
  const open = async () => {
    const bridge = await installEgoLinuxBridge({ headless: true, target: {} });
    bridges.push(bridge);
    return bridge;
  };
  const browser = async () =>
    new InternalCdp((await ensureBrowser("Default", { headless: true })).internal);
  const quitBrowser = async () => {
    await closeBrowser("Default");
    while (await ensureBrowser("Default", { launch: false })) {
      await new Promise((done) => setTimeout(done, 100));
    }
  };

  try {
    const first = await open();
    const task = await first.ego.createTaskSpace("restart");
    first.ego.useTaskSpace(task.id);
    const ids = {};
    for (const path of ["/mail", "/docs", "/shop"]) {
      ids[path] = (await first.ego.createTab(base + path)).targetId;
    }
    const cdp = await browser();
    const { contextId } = new SpaceStore(resolveProfile("Default")).byId(task.id);
    const user = await cdp.send("Target.createTarget", {
      url: `${base}/user`,
      browserContextId: contextId,
    });
    const activated = new Promise((done) => { first.ego.onCDPMessage = done; });
    first.ego.sendCDPMessage(JSON.stringify({
      id: 1,
      method: "Target.activateTarget",
      params: { targetId: ids["/docs"] },
    }));
    await activated;

    const ledgerPath = join(home, `space-${task.id}.json`);
    await writeFile(ledgerPath, JSON.stringify({
      ...ledgerBefore,
      browserInstanceId: `browser-host:${first.instanceKey()}`,
      spaceId: task.id,
      unmanagedTargets: { [user.targetId]: "unknown" },
      pages: {
        p1: { targetId: ids["/shop"], openedBy: "agent" },
        p3: { targetId: ids["/mail"], openedBy: "agent" },
        p5: { targetId: ids["/docs"], openedBy: "agent" },
      },
    }));
    const expected = {
      labels: { p1: "/shop", p3: "/mail", p5: "/docs" },
      user: ["/user"],
      active: "/docs",
      inFront: ["/docs"],
    };
    const observe = async (bridge) => {
      const { tabs } = await bridge.ego.listTabs();
      const connection = await browser();
      const paths = new Map();
      const inFront = [];
      for (const tab of tabs) {
        const session = await connection.attach(tab.targetId);
        const { result } = await connection.send(
          "Runtime.evaluate",
          { expression: "document.visibilityState" },
          session,
        );
        await connection.detach(session);
        const path = tab.url.replace(base, "");
        paths.set(tab.targetId, path);
        if (result.value === "visible") inFront.push(path);
      }
      const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
      return {
        instance: ledger.browserInstanceId,
        seen: {
          labels: Object.fromEntries(
            Object.entries(ledger.pages).map(([label, page]) => [label, paths.get(page.targetId)]),
          ),
          user: Object.keys(ledger.unmanagedTargets).map((id) => paths.get(id)),
          active: paths.get(tabs.find((tab) => tab.active)?.targetId),
          inFront,
        },
      };
    };
    // The harness reads its instance id once, when the process starts.
    const instance = `browser-host:${first.instanceKey()}`;
    assert.deepEqual(await observe(first), { instance, seen: expected });

    await t.test("when it goes away during a run", async () => {
      await quitBrowser();
      assert.deepEqual(await observe(first), { instance, seen: expected });
    });

    await t.test("when it restarts between runs", async () => {
      await first.flushTabs();
      first.dispose();
      await quitBrowser();
      const second = await open();
      second.ego.useTaskSpace(task.id);
      assert.deepEqual(await observe(second), {
        instance: `browser-host:${second.instanceKey()}`,
        seen: expected,
      });
      second.dispose();
    });

    await t.test("when `ego-browser sync` was the one to reopen the Space", async () => {
      await quitBrowser();
      // That command does not know where the harness keeps its ledgers.
      process.env.EGO_BROWSER_STATE_DIR = join(home, "elsewhere");
      const sync = await open();
      await sync.syncSpaces();
      sync.dispose();
      await quitBrowser();
      process.env.EGO_BROWSER_STATE_DIR = home;
      const third = await open();
      third.ego.useTaskSpace(task.id);
      assert.deepEqual(await observe(third), {
        instance: `browser-host:${third.instanceKey()}`,
        seen: expected,
      });
    });
  } finally {
    for (const bridge of bridges) bridge.dispose();
    await quitBrowser();
    await new Promise((done) => server.close(done));
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
