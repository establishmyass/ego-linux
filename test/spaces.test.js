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
import { collectAccessibility } from "../src/snapshot.js";
import {
  listContextTargets,
  parsePermissionPolicy,
  SpaceStore,
  syncCookies,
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

test("cookie copying falls back to an attached page session", async () => {
  const cookie = { name: "session", value: "login", domain: "fixture.test", path: "/" };
  const cleanup = [];
  const cdp = {
    async attach(targetId) { assert.equal(targetId, "cookie-page"); return "cookie-session"; },
    async detach(sessionId) { cleanup.push(sessionId); },
    async send(method, params, sessionId) {
      if (method === "Storage.getCookies") return { cookies: params.browserContextId ? [] : [cookie] };
      if (method === "Storage.setCookies") throw new Error("unsupported method");
      if (method === "Target.createTarget") {
        assert.equal(params.browserContextId, "space");
        return { targetId: "cookie-page" };
      }
      if (method === "Network.setCookies") {
        assert.equal(sessionId, "cookie-session");
        assert.deepEqual(params.cookies, [cookie]);
        return {};
      }
      assert.equal(method, "Target.closeTarget");
      cleanup.push(params.targetId);
      return {};
    },
  };
  assert.equal(await syncCookies(cdp, "space"), 1);
  assert.deepEqual(cleanup, ["cookie-session", "cookie-page"]);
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
      if (url.pathname === "/oopif-host") {
        response.end(`<iframe src="http://localhost:${server.address().port}/private-frame"></iframe>`);
        return;
      }
      if (url.pathname === "/private-frame") {
        response.end('<button>Other Space secret</button>');
        return;
      }
      response.end(url.pathname === "/frames"
        ? '<button>Top</button><iframe src="/child-frame"></iframe>'
        : url.pathname === "/child-frame"
          ? '<button>Inside frame</button>'
          : `<h1>${url.pathname}</h1><p>${request.headers.cookie || ""}</p>`);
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

      await t.test("snapshot subtree requests honor the child frame", async () => {
        const [task] = await bridge.listSpaces();
        const frameTask = await bridge.ego.createTaskSpace("frame-subtree");
        bridge.ego.useTaskSpace(frameTask.id);
        try {
          for (const options of [
            "invalid", [], { scope: "unknown" }, { scope: "subtree" },
            { scope: "subtree", root: -1 }, { root: 1 }, { frameId: "frame" },
            { scope: "subtree", root: 1, frameId: 7 },
            { scope: "subtree", root: 1, frameId: "" },
          ]) {
            await assert.rejects(bridge.ego.snapshot(options),
              error => error.error_code === "EGO_INVALID_ARGUMENT");
          }
          await bridge.ego.createTab(`${base}/frames`);
          let inside;
          await waitFor(async () => {
            const full = await bridge.ego.snapshot({ scope: "full_page" });
            inside = full.refs.find((ref) => ref.name === "Inside frame");
            return inside?.frameId;
          }, "child-frame snapshot ref never appeared");
          const subtree = await bridge.ego.snapshot({
            scope: "subtree", root: inside.backendNodeId, frameId: inside.frameId,
          });
          assert.match(subtree.content, /button "Inside frame"/);
          assert.ok(!subtree.content.includes('button "Top"'));
          await assert.rejects(bridge.ego.snapshot({
            scope: "subtree", root: inside.backendNodeId, frameId: "missing-frame",
          }), error => error.error_code === "EGO_INVALID_ARGUMENT" && /frameId was not found/.test(error.message));
          await assert.rejects(bridge.ego.snapshot({
            scope: "subtree", root: 2147483647, frameId: inside.frameId,
          }), error => error.error_code === "EGO_INVALID_ARGUMENT" && /was not found in the page content/.test(error.message));
        } finally {
          await bridge.ego.closeTaskSpace();
          bridge.ego.useTaskSpace(task.id);
        }
      });

      await t.test("snapshots exclude iframes in another Space", async () => {
        const [original] = await bridge.listSpaces();
        const selected = await bridge.ego.createTaskSpace("snapshot-selected");
        bridge.ego.useTaskSpace(selected.id);
        const selectedTab = await bridge.ego.createTab(`${base}/selected-page`);
        const other = await bridge.ego.createTaskSpace("snapshot-private");
        bridge.ego.useTaskSpace(other.id);
        try {
          await bridge.ego.createTab(`${base}/oopif-host`);
          const privateSpace = new SpaceStore(
            listProfiles().find(profile => profile.id === profileId),
          ).byId(other.id);
          let privateFrame;
          await waitFor(async () => {
            const { targetInfos } = await cdp.send("Target.getTargets");
            privateFrame = targetInfos.find(info => info.type === "iframe" &&
              info.browserContextId === privateSpace.contextId);
            return privateFrame;
          }, "private Space's out-of-process iframe never appeared");
          const attached = [];
          const trees = await collectAccessibility({
            send: cdp.send.bind(cdp),
            detach: cdp.detach.bind(cdp),
            attach: async targetId => {
              attached.push(targetId);
              return cdp.attach(targetId);
            },
          }, selectedTab.targetId);
          try {
            assert.ok(!attached.includes(privateFrame.targetId),
              "snapshot collector attached to another Space's iframe");
          } finally {
            for (const sessionId of trees.attached) await cdp.detach(sessionId);
          }
          bridge.ego.useTaskSpace(selected.id);
          const snapshot = await bridge.ego.snapshot({ scope: "full_page" });
          assert.match(snapshot.content, /selected-page/);
          assert.ok(!snapshot.content.includes("Other Space secret"), snapshot.content);
        } finally {
          bridge.ego.useTaskSpace(other.id);
          await bridge.ego.closeTaskSpace();
          bridge.ego.useTaskSpace(selected.id);
          await bridge.ego.closeTaskSpace();
          bridge.ego.useTaskSpace(original.id);
        }
      });

      await t.test("the Space's storage and login are captured before a restart", async () => {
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
        await cdp.send("Storage.setCookies", {
          browserContextId: store.byId(task.id).contextId,
          cookies: [{ name: "agent-session", value: "agent-login", domain: "127.0.0.1",
            path: "/", httpOnly: true },
            { name: "removed-session", value: "old-login", domain: "127.0.0.1", path: "/" }],
        });
        assert.ok(!(await profileJar()).includes("agent-session"));
        await bridge.ego.snapshot({ scope: "full_page" });
        const cookieSession = await cdp.attach(pageB.targetId);
        try {
          await cdp.send("Network.deleteCookies", {
            name: "removed-session", domain: "127.0.0.1", path: "/",
          }, cookieSession);
        } finally {
          await cdp.detach(cookieSession);
        }
        await bridge.ego.snapshot({ scope: "full_page" });
        assert.ok(!JSON.stringify(await bridge.listSpaces()).includes("agent-login"));
        assert.ok(!JSON.stringify(await bridge.ego.listTaskSpaces()).includes("agent-login"));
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
        const { cookies: restoredCookies } = await afterRestart.send("Storage.getCookies", {
          browserContextId: space.contextId,
        });
        const login = restoredCookies.find(cookie => cookie.name === "agent-session");
        assert.equal(login?.value, "agent-login");
        assert.equal(login?.httpOnly, true);
        assert.ok(!restoredCookies.some(cookie => cookie.name === "removed-session"));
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

      await t.test("the agent cannot end a Space the user controls", async () => {
        const { ego } = relaunched;
        const task = await ego.createTaskSpace("user-login");
        ego.useTaskSpace(task.id);
        const tab = await ego.createTab(`${base}/half-typed-login`);
        const conn = new InternalCdp(
          (await ensureBrowser(profileId, { headless: true })).internal,
        );
        const isOpen = async () => {
          const { targetInfos } = await conn.send("Target.getTargets");
          return targetInfos.some((info) => info.targetId === tab.targetId);
        };
        const ownership = async () =>
          (await relaunched.listSpaces()).find((space) => space.id === task.id)?.ownership;

        await ego.handOffTaskSpace();
        for (const end of ["closeTaskSpace", "completeTaskSpace"]) {
          const refused = await ego[end]();
          assert.equal(refused.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL", end);
        }
        assert.equal(await isOpen(), true, "the user's tab is still open");
        assert.equal(await ownership(), "agentDelegatedToUser");

        // A completed Space belongs to the user until the agent claims it.
        await ego.takeOverTaskSpace();
        assert.match(await ego.completeTaskSpace(), /completed/);
        assert.equal((await ego.closeTaskSpace()).error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
        assert.equal(await isOpen(), true, "a completed Space keeps its tabs");
        await ego.claimTaskSpace(task.id);
        assert.match(await ego.closeTaskSpace(), /closed/);
        assert.equal(await isOpen(), false);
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
