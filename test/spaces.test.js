import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeBrowser, ensureBrowser, listProfiles } from "../src/chromium.js";
import { InternalCdp } from "../src/cdp.js";
import { installEgoLinuxBridge } from "../src/native.js";
import {
  listContextTargets,
  parsePermissionPolicy,
  SpaceStore,
} from "../src/spaces.js";

// Every module reads EGO_LINUX_HOME lazily, so setting it here isolates the
// whole file from the developer's real profiles.
process.env.EGO_LINUX_HOME = await mkdtemp(join(tmpdir(), "ego-linux-spaces-"));
process.env.EGO_BROWSER_STATE_DIR = await mkdtemp(join(tmpdir(), "ego-linux-ledger-"));
process.env.EGO_LINUX_HEADLESS = "1";

async function removeHome(path) {
  // Chromium keeps writing into the profile for a moment after Browser.close.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((done) => setTimeout(done, 200));
    }
  }
}

async function waitFor(condition, message, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(message);
}

test("permission policies parse and reject unknown shapes", () => {
  assert.equal(parsePermissionPolicy(undefined), null);
  assert.deepEqual(parsePermissionPolicy("deny").setting, "denied");
  const grant = parsePermissionPolicy("grant:geolocation,camera");
  assert.equal(grant.setting, "granted");
  assert.deepEqual(grant.names, ["geolocation", "camera"]);
  assert.throws(() => parsePermissionPolicy("nonsense"), /invalid permissions policy/);
  assert.throws(() => parsePermissionPolicy("grant:usb"), /no supported permission/);
});

test(
  "spaces inherit logins, survive a browser restart and honor user control",
  { timeout: 240_000 },
  async (t) => {
    const server = createServer((request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname === "/cookie") {
        response.setHeader("set-cookie", `${url.searchParams.get("c")}=1; Path=/`);
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<h1>${url.pathname}</h1><p>${request.headers.cookie || ""}</p>`);
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${server.address().port}`;
    const profileId = listProfiles()[0].id;
    let bridge;
    let relaunched;

    try {
      const runtime = await ensureBrowser(profileId, { headless: true });
      const cdp = new InternalCdp(runtime.internal);
      const profileJar = async () => {
        const { cookies = [] } = await cdp.send("Storage.getCookies", {});
        return cookies.map((cookie) => cookie.name);
      };
      const spaceJar = async (contextId) => {
        const { cookies = [] } = await cdp.send("Storage.getCookies", {
          browserContextId: contextId,
        });
        return cookies.map((cookie) => cookie.name);
      };

      await t.test("a Space is seeded with the profile's cookies", async () => {
        await cdp.send("Target.createTarget", { url: `${base}/cookie?c=seed` });
        await waitFor(
          async () => (await profileJar()).includes("seed"),
          "seed cookie never reached the profile context",
        );
        bridge = await installEgoLinuxBridge({ headless: true });
        const task = await bridge.ego.createTaskSpace("parity");
        bridge.ego.useTaskSpace(task.id);
        const space = new SpaceStore(
          listProfiles().find((profile) => profile.id === profileId),
        ).byId(task.id);
        assert.ok((await spaceJar(space.contextId)).includes("seed"));
      });

      await t.test("a login made later reaches the Space on its next tab", async () => {
        const [task] = await bridge.listSpaces();
        await cdp.send("Target.createTarget", { url: `${base}/cookie?c=late` });
        await waitFor(
          async () => (await profileJar()).includes("late"),
          "late cookie never reached the profile context",
        );
        const space = new SpaceStore(
          listProfiles().find((profile) => profile.id === profileId),
        ).byId(task.id);
        assert.ok(!(await spaceJar(space.contextId)).includes("late"));
        bridge.ego.useTaskSpace(task.id);
        await bridge.ego.createTab(`${base}/page-b`);
        assert.ok((await spaceJar(space.contextId)).includes("late"));
        const recorded = new SpaceStore(
          listProfiles().find((profile) => profile.id === profileId),
        ).byId(task.id).tabs;
        assert.ok(recorded.some((tab) => tab.url.includes("/page-b")));
      });

      await t.test("the Space's localStorage is captured before a restart", async () => {
        const [task] = await bridge.listSpaces();
        const store = new SpaceStore(
          listProfiles().find((profile) => profile.id === profileId),
        );
        const targets = await listContextTargets(cdp, store.byId(task.id).contextId);
        const pageB = targets.find((target) => target.url.includes("/page-b"));
        assert.ok(pageB, "page-b tab exists");
        const session = await cdp.attach(pageB.targetId);
        await cdp.send(
          "Runtime.evaluate",
          {
            expression:
              "localStorage.setItem('token', 'tok-123'); sessionStorage.setItem('sess', 's-1');",
          },
          session,
        );
        await cdp.detach(session);
        await bridge.ego.snapshot({ scope: "full_page" });
        const record = new SpaceStore(
          listProfiles().find((profile) => profile.id === profileId),
        ).byId(task.id);
        assert.equal(record.storage?.[base]?.token, "tok-123", JSON.stringify(record.storage));
        assert.equal(
          record.tabs.find((tab) => tab.url.includes("/page-b"))?.session?.sess,
          "s-1",
        );
      });

      await t.test("a restarted browser reopens the Space's tabs", async () => {
        const [task] = await bridge.listSpaces();
        bridge.dispose();
        await closeBrowser(profileId);
        // Chromium can leave DevToolsActivePort behind; the endpoint going away
        // is the condition that matters, not the file.
        await waitFor(
          async () => (await ensureBrowser(profileId, { launch: false })) === null,
          "browser never finished closing",
          20_000,
        );

        relaunched = await installEgoLinuxBridge({ headless: true });
        relaunched.ego.useTaskSpace(task.id);
        const { tabs } = await relaunched.ego.listTabs();
        const urls = tabs.map((tab) => tab.url);
        assert.ok(urls.some((url) => url.includes("/page-b")), urls.join(","));

        // The recorded localStorage is re-seeded before the app boots. The
        // pre-restart connection is dead, so take a fresh one.
        const afterRestart = new InternalCdp(
          (await ensureBrowser(profileId, { headless: true })).internal,
        );
        const store = new SpaceStore(
          listProfiles().find((profile) => profile.id === profileId),
        );
        const space = store.byId(task.id);
        const restored = (
          await listContextTargets(afterRestart, space.contextId)
        ).find((target) => target.url.includes("/page-b"));
        assert.ok(restored, "page-b was restored");
        const session = await afterRestart.attach(restored.targetId);
        let restoredStorage = {};
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const { result } = await afterRestart.send(
            "Runtime.evaluate",
            {
              expression:
                "({token: localStorage.getItem('token'), sess: sessionStorage.getItem('sess')})",
              returnByValue: true,
            },
            session,
          );
          restoredStorage = result?.value ?? {};
          if (restoredStorage.token === "tok-123" && restoredStorage.sess === "s-1") break;
          await new Promise((done) => setTimeout(done, 200));
        }
        await afterRestart.detach(session);
        assert.equal(restoredStorage.token, "tok-123");
        assert.equal(restoredStorage.sess, "s-1");

        // The revived Space's page labels point at the restored tabs again.
        const ledger = JSON.parse(
          await readFile(
            join(process.env.EGO_BROWSER_STATE_DIR, `space-${task.id}.json`),
            "utf8",
          ),
        );
        assert.equal(ledger.initialized, true);
        const labeled = Object.values(ledger.pages).map((entry) => entry.targetId);
        assert.ok(labeled.includes(restored.targetId), JSON.stringify(ledger.pages));
        assert.deepEqual(
          ledger.usedLabels.sort(),
          Object.keys(ledger.pages).sort(),
        );
      });

      await t.test("user control pauses and resumes the agent", async () => {
        const [task] = await relaunched.listSpaces();
        await relaunched.setSpaceOwnership(task.id, "agentDelegatedToUser");
        const blocked = await relaunched.ego.createTab(`${base}/blocked`);
        assert.equal(blocked.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
        await assert.rejects(
          relaunched.ego.snapshot({ maxResultLength: 8 }),
          (error) => error.error_code === "EGO_TASK_SPACE_USER_IN_CONTROL",
        );

        await relaunched.setSpaceOwnership(task.id, "agent");
        const allowed = await relaunched.ego.createTab(`${base}/allowed`);
        assert.equal(
          typeof allowed.targetId,
          "string",
          `createTab after takeover: ${JSON.stringify(allowed)}`,
        );

        const synced = await relaunched.syncSpaces();
        assert.ok(synced.length >= 1);
        assert.ok(synced.every((entry) => typeof entry.added === "number"));
      });

      await t.test("raw CDP stays inside the selected Space", async () => {
        const [task] = await relaunched.listSpaces();
        const other = await relaunched.ego.createTaskSpace("parity-other");
        await relaunched.ego.useTaskSpace(other.id);
        const otherTab = await relaunched.ego.createTab(`${base}/other`);
        relaunched.ego.useTaskSpace(task.id);

        const responses = new Map();
        let nextId = 1;
        relaunched.ego.onCDPMessage = (text) => {
          let message;
          try {
            message = JSON.parse(text);
          } catch {
            return;
          }
          if (message.id !== undefined && responses.has(message.id)) {
            const settle = responses.get(message.id);
            responses.delete(message.id);
            settle(message);
          }
        };
        const call = (method, params = {}) =>
          new Promise((resolvePromise, reject) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              responses.delete(id);
              reject(new Error(`timed out: ${method}`));
            }, 5000);
            responses.set(id, (message) => {
              clearTimeout(timer);
              if (message.error) reject(new Error(message.error.message));
              else resolvePromise(message.result);
            });
            relaunched.ego.sendCDPMessage(JSON.stringify({ id, method, params }));
          });

        const store = new SpaceStore(
          listProfiles().find((profile) => profile.id === profileId),
        );
        const contextId = store.byId(task.id).contextId;

        const { targetInfos } = await call("Target.getTargets");
        assert.ok(
          targetInfos.length > 0 &&
            targetInfos.every((info) => info.browserContextId === contextId),
          JSON.stringify(targetInfos.map((info) => info.browserContextId)),
        );
        await assert.rejects(
          call("Target.attachToTarget", { targetId: otherTab.targetId, flatten: true }),
          /outside this task space/,
        );
        await assert.rejects(
          call("Target.closeTarget", { targetId: otherTab.targetId }),
          /outside this task space/,
        );
        await assert.rejects(call("Target.getBrowserContexts"), /not available/);

        const created = await call("Target.createTarget", { url: "about:blank" });
        const { tabs } = await relaunched.ego.listTabs();
        assert.ok(
          tabs.some((tab) => tab.targetId === created.targetId),
          "a CDP-created target lands in the Space",
        );

        // A cookie that only exists in the profile context must not be visible.
        const conn = new InternalCdp(
          (await ensureBrowser(profileId, { headless: true })).internal,
        );
        await conn.send("Target.createTarget", { url: `${base}/cookie?c=default-only` });
        for (let attempt = 0; attempt < 40; attempt += 1) {
          const { cookies = [] } = await conn.send("Storage.getCookies", {});
          if (cookies.some((cookie) => cookie.name === "default-only")) break;
          await new Promise((done) => setTimeout(done, 100));
        }
        const spaceCookies = await call("Storage.getCookies");
        assert.ok(
          !spaceCookies.cookies.some((cookie) => cookie.name === "default-only"),
          "the profile jar is not readable through the Space",
        );

        await relaunched.ego.useTaskSpace(other.id);
        await relaunched.ego.closeTaskSpace();
        relaunched.ego.useTaskSpace(task.id);
      });

      await t.test("a permission policy applies to a new Space", async () => {
        const guarded = await installEgoLinuxBridge({
          headless: true,
          permissions: "deny",
        });
        try {
          const space = await guarded.ego.createTaskSpace("permissions");
          guarded.ego.useTaskSpace(space.id);
          const tab = await guarded.ego.createTab(`${base}/permissions`);
          const source = new InternalCdp(
            (await ensureBrowser(profileId, { headless: true })).internal,
          );
          const session = await source.attach(tab.targetId);
          const { result } = await source.send(
            "Runtime.evaluate",
            {
              expression:
                "(async () => { const out = {}; for (const n of ['geolocation','notifications','camera','microphone','clipboard-read']) { try { out[n] = (await navigator.permissions.query({ name: n })).state } catch { out[n] = 'unsupported' } } return out })()",
              awaitPromise: true,
              returnByValue: true,
            },
            session,
          );
          await source.detach(session);
          const denied = ["geolocation", "notifications", "camera", "microphone"];
          for (const name of denied) {
            assert.equal(result?.value?.[name], "denied", `${name}: ${JSON.stringify(result?.value)}`);
          }
          await guarded.ego.closeTaskSpace();
        } finally {
          guarded.dispose();
        }
      });

      await t.test("opt-in profile storage seeding reaches a new Space", async () => {
        const source = new InternalCdp(
          (await ensureBrowser(profileId, { headless: true })).internal,
        );
        const { targetId: writer } = await source.send("Target.createTarget", {
          url: `${base}/writer`,
        });
        const writerSession = await source.attach(writer);
        await source.send(
          "Runtime.evaluate",
          { expression: "localStorage.setItem('profile-token', 'tok-profile')" },
          writerSession,
        );
        await source.detach(writerSession);

        const seeds = await installEgoLinuxBridge({
          headless: true,
          syncStorage: true,
        });
        try {
          const space = await seeds.ego.createTaskSpace("storage-seed");
          seeds.ego.useTaskSpace(space.id);
          const tab = await seeds.ego.createTab(`${base}/seeded`);
          const session = await source.attach(tab.targetId);
          const { result } = await source.send(
            "Runtime.evaluate",
            { expression: "localStorage.getItem('profile-token')", returnByValue: true },
            session,
          );
          await source.detach(session);
          assert.equal(result?.value, "tok-profile");
          await seeds.ego.closeTaskSpace();
        } finally {
          seeds.dispose();
        }
      });
    } finally {
      bridge?.dispose();
      relaunched?.dispose();
      await closeBrowser(profileId).catch(() => {});
      await new Promise((done) => server.close(done));
      await removeHome(process.env.EGO_LINUX_HOME);
    }
  },
);
