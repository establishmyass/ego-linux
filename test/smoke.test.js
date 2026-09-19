import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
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
        const fs = await import("node:fs");
        const task = await taskSpace("reuse");
        const page = task.page("p1");
        await page.goto("http://127.0.0.1:${port}/", { timeout: 30000 });
        const ledgerPath = process.env.EGO_BROWSER_STATE_DIR + "/space-" + task.id + ".json";
        console.log("FIRST " + (await page.url()));
        console.log("DIAG1 " + JSON.stringify({
          ppid: process.ppid,
          dir: process.env.EGO_BROWSER_STATE_DIR,
          files: fs.readdirSync(process.env.EGO_BROWSER_STATE_DIR),
          ledger: fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, "utf8").slice(0, 240) : "missing",
        }));
        `,
      );
      assert.match(first, /FIRST http:\/\/127\.0\.0\.1:/, first);

      // A second process must resolve the same p1 and its tab, which only works
      // when the harness's browser-instance id matches.
      const second = await runCli(
        home,
        `
        const fs = await import("node:fs");
        const task = await taskSpace("reuse");
        const ledgerPath = process.env.EGO_BROWSER_STATE_DIR + "/space-" + task.id + ".json";
        console.log("DIAG2 " + JSON.stringify({
          ppid: process.ppid,
          id: task.id,
          files: fs.readdirSync(process.env.EGO_BROWSER_STATE_DIR),
          ledger: fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, "utf8").slice(0, 240) : "missing",
        }));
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

function runCli(home, script, command = "nodejs") {
  return new Promise((resolvePromise, reject) => {
    const args =
      command === "nodejs"
        ? [resolve(HERE, "../src/cli.js"), "nodejs", "--sdk-path", sdkPath]
        : [resolve(HERE, "../src/cli.js"), command];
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
