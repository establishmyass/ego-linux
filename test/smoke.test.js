import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { chromiumBinary } from "../src/chromium.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SDK_CANDIDATES = [
  process.env.EGO_BROWSER_SDK,
  resolve(HERE, "../../ego-lite/package/ego-browser/dist/out/index.js"),
].filter(Boolean);
const sdkPath = SDK_CANDIDATES.find((path) => existsSync(path));
let hasChromium = true;
try {
  chromiumBinary();
} catch {
  hasChromium = false;
}

test(
  "ego-browser nodejs drives a real Chromium end to end",
  {
    timeout: 180_000,
    skip:
      !hasChromium || !sdkPath
        ? "needs Chromium and a built ego-browser SDK bundle"
        : false,
  },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "ego-linux-smoke-"));
    const server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        "<!doctype html><h1>Smoke</h1><button>Press</button>",
      );
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address();

    const script = `
      const task = await taskSpace('linux-smoke');
      const page = task.page('p1');
      await page.goto('http://127.0.0.1:${port}/');
      const tree = await page.snapshot({ scope: 'full_page' });
      if (!tree.includes('Smoke')) throw new Error('missing heading: ' + tree);
      if (!/button "Press"/.test(tree)) throw new Error('missing button: ' + tree);
      if (!/root/.test(tree)) throw new Error('missing root: ' + tree);
      await task.finish({ keep: [] });
      console.log('SMOKE_OK');
    `;

    try {
      const output = await runCli(home, script);
      assert.match(output, /SMOKE_OK/, output);
    } finally {
      await new Promise((done) => server.close(done));
      await runCli(home, "", "stop").catch(() => {});
      // Chromium keeps writing into the profile for a moment after close.
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          await rm(home, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((done) => setTimeout(done, 200));
        }
      }
    }
  },
);

test(
  "a Space and its page labels survive across CLI runs",
  {
    timeout: 180_000,
    skip:
      !hasChromium || !sdkPath
        ? "needs Chromium and a built ego-browser SDK bundle"
        : false,
  },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "ego-linux-reuse-"));
    const server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><h1>Reuse</h1>");
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address();
    try {
      const first = await runCli(
        home,
        `
        const task = await taskSpace("reuse");
        const page = task.page("p1");
        await page.goto("http://127.0.0.1:${port}/", { timeout: 30000 });
        await page.evaluate("localStorage.setItem('deleted', 'old')");
        await page.snapshot();
        await page.evaluate("localStorage.removeItem('deleted')");
        await page.snapshot();
        console.log("FIRST " + (await page.url()));
        `,
      );
      assert.match(first, /FIRST http:\/\/127\.0\.0\.1:/, first);

      // A second process must resolve the same p1 and its tab, which only works
      // when the harness's browser-instance id matches.
      const second = await runCli(
        home,
        `
        const task = await taskSpace("reuse");
        const page = task.page("p1");
        const tree = await page.snapshot({ scope: "full_page" });
        console.log("SECOND " + (await page.url()) + " " + tree.includes("Reuse"));
        `,
      );
      assert.match(second, /SECOND http:\/\/127\.0\.0\.1:\d+\/ true/, second);

      // A browser restart revives the Space; the bridge re-adopts the harness
      // ledger so the same label still resolves in a later run.
      await runCli(home, "", "stop").catch(() => {});
      const third = await runCli(
        home,
        `
        const task = await taskSpace("reuse");
        const page = task.page("p1");
        console.log("THIRD " + (await page.url()));
        if (await page.evaluate("localStorage.getItem('deleted')") !== null) {
          throw Error("deleted storage key returned after restart");
        }
        await completeTaskSpace("reuse", { keep: false });
        `,
      );
      assert.match(third, /THIRD http:\/\/127\.0\.0\.1:\d+\//, third);
    } finally {
      await new Promise((done) => server.close(done));
      await runCli(home, "", "stop").catch(() => {});
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          await rm(home, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((done) => setTimeout(done, 200));
        }
      }
    }
  },
);

test("public CLI handles a dialog, popup, and download", {
  timeout: 180_000,
  skip: !hasChromium || !sdkPath ? "needs Chromium and a built SDK bundle" : false,
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "ego-linux-events-"));
  const saved = join(home, "saved.txt");
  const server = createServer((request, response) => {
    if (request.url === "/download") {
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-disposition": 'attachment; filename="saved.txt"',
      });
      response.end("download works\n");
    } else if (request.url === "/popup") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<h1>Popup works</h1>");
    } else {
      response.writeHead(200, { "content-type": "text/html" });
      response.end('<button id="dialog" onclick="document.title=prompt(\'Name?\')">Prompt</button><a id="popup" href="/popup" target="_blank">Popup</a><a id="download" href="/download">Download</a>');
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const output = await runCli(home, `
      const task = await taskSpace("events");
      const page = task.page("p1");
      await page.goto(${JSON.stringify(base)});
      const receipt = await page.click("#dialog");
      if (receipt.dialog?.type !== "prompt") throw Error("prompt receipt missing");
      await page.acceptDialog("Linux");
      if (await page.title() !== "Linux") throw Error("prompt result missing");
      const popupPromise = page.waitForEvent("popup", { timeout: 3000 });
      await page.click("#popup");
      const popup = await popupPromise;
      if (!(await popup.url()).endsWith("/popup")) throw Error("popup URL missing");
      const downloadPromise = page.waitForEvent("download", { timeout: 3000 });
      await page.click("#download");
      const download = await downloadPromise;
      await download.saveAs(${JSON.stringify(saved)});
      await task.finish({ keep: [] });
      console.log("EVENTS_OK");
    `);
    assert.match(output, /EVENTS_OK/);
    assert.equal(await readFile(saved, "utf8"), "download works\n");
  } finally {
    await new Promise((done) => server.close(done));
    await runCli(home, "", "stop").catch(() => {});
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

test("a running CLI observes a handoff from another process", {
  timeout: 180_000,
  skip: !hasChromium || !sdkPath ? "needs Chromium and a built SDK bundle" : false,
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "ego-linux-handoff-"));
  let release;
  let markReady;
  const ready = new Promise((resolveReady) => { markReady = resolveReady; });
  const server = createServer((_request, response) => {
    release = () => response.end("continue");
    markReady();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const gate = `http://127.0.0.1:${server.address().port}/`;
  const running = runCli(home, `
    const task = await taskSpace("handoff-race");
    await fetch(${JSON.stringify(gate)});
    await task.page("p1").snapshot();
    console.log("UNEXPECTED_ACTION");
  `);
  try {
    await Promise.race([
      ready,
      running.then(() => { throw Error("agent exited before reaching handoff gate"); }),
    ]);
    await runCli(home, "", ["handoff", "handoff-race"]);
    release();
    await assert.rejects(running, (error) => {
      assert.match(error.message, /browser commands are paused/);
      assert.match(error.message, /takeOverTaskSpace\(spaceId\)/);
      assert.doesNotMatch(error.message, /UNEXPECTED_ACTION/);
      return true;
    });
    await runCli(home, "", ["takeover", "handoff-race"]);
    await runCli(home, 'await completeTaskSpace("handoff-race", { keep: false })');
  } finally {
    release?.();
    await running.catch(() => {});
    await new Promise((done) => server.close(done));
    await runCli(home, "", "stop").catch(() => {});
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

test("two profiles keep distinct Space ids and pages across CLI runs", {
  timeout: 180_000,
  skip: !hasChromium || !sdkPath ? "needs Chromium and a built SDK bundle" : false,
}, async () => {
  const home = await mkdtemp(join(tmpdir(), "ego-linux-two-profiles-"));
  try {
    await runCli(home, "", ["create-profile", "Work"]);
    const personal = await runCli(home, `
      const task = await taskSpace("personal", { profileId: "Default" });
      await task.page("p1").goto("data:text/html,<h1>Personal</h1>");
      console.log("PERSONAL_ID " + task.spaceId);
    `);
    const work = await runCli(home, `
      const task = await taskSpace("work", { profileId: "work" });
      await task.page("p1").goto("data:text/html,<h1>Work</h1>");
      console.log("WORK_ID " + task.spaceId);
    `);
    const personalId = Number(personal.match(/PERSONAL_ID (\d+)/)?.[1]);
    const workId = Number(work.match(/WORK_ID (\d+)/)?.[1]);
    assert.ok(Number.isSafeInteger(personalId) && Number.isSafeInteger(workId));
    assert.notEqual(personalId, workId);

    await runCli(home, "", ["stop", "Default"]);
    await runCli(home, "", ["stop", "work"]);
    for (const [id, heading] of [[personalId, "Personal"], [workId, "Work"]]) {
      const resumed = await runCli(home, `
        const task = await taskSpace(${id});
        console.log(await task.page("p1").snapshot());
      `);
      assert.match(resumed, new RegExp(`heading "${heading}"`));
    }
  } finally {
    await runCli(home, "", ["stop", "Default"]).catch(() => {});
    await runCli(home, "", ["stop", "work"]).catch(() => {});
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

function runCli(home, script, command = "nodejs") {
  return new Promise((resolvePromise, reject) => {
    const args =
      command === "nodejs"
        ? [resolve(HERE, "../src/cli.js"), "nodejs", "--sdk-path", sdkPath]
        : [resolve(HERE, "../src/cli.js"), ...(Array.isArray(command) ? command : [command])];
    const child = spawn(
      process.execPath,
      args,
      {
        env: {
          ...process.env,
          EGO_LINUX_HOME: home,
          // Keep the harness page ledger in the temp home as well, so the
          // test never reads or writes the real ~/.ego-browser.
          EGO_BROWSER_STATE_DIR: join(home, "sdk-state"),
          EGO_LINUX_HEADLESS: "1",
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolvePromise(`${stdout}\n${stderr}`);
      else reject(new Error(`cli exited ${code}\n${stdout}\n${stderr}`));
    });
    child.stdin.end(script);
  });
}
