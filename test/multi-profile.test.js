import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeBrowser, createProfile, resolveProfile } from "../src/chromium.js";
import { installEgoLinuxBridge } from "../src/native.js";

test("numeric Space ids route to the right Linux profile", { timeout: 60_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), "ego-linux-multi-profile-"));
  process.env.EGO_LINUX_HOME = home;
  process.env.EGO_LINUX_HEADLESS = "1";
  createProfile("Work");
  let bridge;
  try {
    bridge = await installEgoLinuxBridge({ headless: true });
    const personal = await bridge.ego.createTaskSpace("personal", "Default");
    const work = await bridge.ego.createTaskSpace("work", "work");
    assert.notEqual(personal.id, work.id);

    bridge.ego.useTaskSpace(personal.id);
    await bridge.ego.createTab("about:blank#personal");
    const personalTabs = await bridge.ego.listTabs();
    assert.ok(personalTabs.tabs.some((tab) => tab.url.endsWith("#personal")));
    assert.ok(!personalTabs.tabs.some((tab) => tab.url.endsWith("#work")));

    bridge.ego.useTaskSpace(work.id);
    await bridge.ego.createTab("about:blank#work");
    const workTabs = await bridge.ego.listTabs();
    assert.ok(workTabs.tabs.some((tab) => tab.url.endsWith("#work")));
    assert.ok(!workTabs.tabs.some((tab) => tab.url.endsWith("#personal")));

    const controller = await installEgoLinuxBridge({ lazy: true, target: {} });
    try {
      bridge.ego.useTaskSpace(personal.id);
      await bridge.ego.listTabs();
      await controller.setSpaceOwnership(personal.id, "agentDelegatedToUser");
      const rawError = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 200);
        bridge.ego.onSendCDPMessageError = (_message, code) => {
          clearTimeout(timer);
          resolve(code);
        };
        bridge.ego.sendCDPMessage(JSON.stringify({ id: 9001, method: "Browser.getVersion" }));
      });
      assert.equal(rawError, "EGO_TASK_SPACE_USER_IN_CONTROL");
      const blocked = await bridge.ego.createTab("about:blank#blocked");
      assert.equal(blocked.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
      await controller.setSpaceOwnership(personal.id, "agent");
    } finally {
      controller.dispose();
    }

    bridge.ego.useTaskSpace(work.id);
    await bridge.ego.closeTaskSpace();
    bridge.ego.useTaskSpace(personal.id);
    await bridge.ego.closeTaskSpace();
  } finally {
    bridge?.dispose();
    await Promise.all([closeBrowser("Default"), closeBrowser("work")]);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await rm(home, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((done) => setTimeout(done, 200));
      }
    }
  }
});

test("legacy duplicate ids are rejected before browser startup", async () => {
  const home = await mkdtemp(join(tmpdir(), "ego-linux-duplicate-"));
  process.env.EGO_LINUX_HOME = home;
  createProfile("Work");
  for (const id of ["Default", "work"]) {
    const profile = resolveProfile(id);
    await writeFile(join(profile.dir, "spaces.json"), JSON.stringify({
      nextId: 2,
      spaces: [{ id: 1, name: id, contextId: `old-${id}` }],
    }));
  }
  try {
    await assert.rejects(
      installEgoLinuxBridge({ headless: true }),
      /Space id 1 belongs to both/,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
