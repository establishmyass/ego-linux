#!/usr/bin/env node
// Scripted workflow comparison, not an agent task-success score.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

import { chromiumBinary } from "../src/chromium.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "../src/cli.js");
const RUNS = 20;
const require = createRequire(import.meta.url);

function run(command, args, { env = process.env, stdin = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env });
    let output = "";
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${command} timed out\n${output}`));
    }, 60_000);
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      code === 0
        ? resolve(output)
        : reject(new Error(output || `exit ${code}`));
    });
    child.stdin.end(stdin);
  });
}

async function playwrightWorker(endpoint, base, saved) {
  const browser = await chromium.connect(endpoint);
  const context = await browser.newContext({ acceptDownloads: true });
  try {
    const page = await context.newPage();
    await page.goto(`${base}/login`);
    await page.locator("#user").fill("agent");
    await page.locator("#password").fill("demo");
    await page.locator("#sign-in").click();
    await page.waitForURL("**/form");
    await page.locator("#note").fill("hello Linux");
    await page.locator("#save").click();
    if (
      (await page.evaluate(
        () => document.querySelector("#result").textContent,
      )) !== "hello Linux"
    ) {
      throw new Error("form result missing");
    }
    const popupPromise = page.waitForEvent("popup");
    await page.locator("#help").click();
    const popup = await popupPromise;
    if (
      !(
        await popup.evaluate(() => document.querySelector("h1").textContent)
      ).includes("Help")
    ) {
      throw new Error("popup missing");
    }
    const downloadPromise = page.waitForEvent("download");
    await page.locator("#download").click();
    await (await downloadPromise).saveAs(saved);
  } finally {
    await context.close();
    await browser.close();
  }
}

function egoScript(base, saved, index) {
  return `
    const task = await taskSpace("compare-${index}");
    const page = task.page("p1");
    await page.goto(${JSON.stringify(`${base}/login`)});
    await page.fill("#user", "agent");
    await page.fill("#password", "demo");
    await page.click("#sign-in");
    await page.waitForURL("**/form");
    await page.fill("#note", "hello Linux");
    await page.click("#save");
    if (await page.evaluate("document.querySelector('#result').textContent") !== "hello Linux") throw Error("form result missing");
    const popupPromise = page.waitForEvent("popup", { timeout: 3000 });
    await page.click("#help");
    const popup = await popupPromise;
    if (!(await popup.evaluate("document.querySelector('h1').textContent")).includes("Help")) throw Error("popup missing");
    const downloadPromise = page.waitForEvent("download", { timeout: 3000 });
    await page.click("#download");
    await (await downloadPromise).saveAs(${JSON.stringify(saved)});
    await task.finish({ keep: [] });
  `;
}

function fixture(request, response) {
  const url = new URL(request.url, "http://127.0.0.1");
  if (url.pathname === "/auth") {
    if (
      url.searchParams.get("user") !== "agent" ||
      url.searchParams.get("password") !== "demo"
    ) {
      response.writeHead(403).end("bad credentials");
      return;
    }
    response
      .writeHead(302, {
        location: "/form",
        "set-cookie": "sid=ok; HttpOnly; SameSite=Lax",
      })
      .end();
    return;
  }
  if (url.pathname === "/form" && !request.headers.cookie?.includes("sid=ok")) {
    response.writeHead(401).end("login required");
    return;
  }
  if (url.pathname === "/download") {
    response
      .writeHead(200, {
        "content-type": "text/plain",
        "content-disposition": 'attachment; filename="result.txt"',
      })
      .end("workflow complete\n");
    return;
  }
  response.writeHead(200, { "content-type": "text/html" });
  if (url.pathname === "/login") {
    response.end(
      '<form action="/auth"><input id="user" name="user"><input id="password" name="password" type="password"><button id="sign-in">Sign in</button></form>',
    );
  } else if (url.pathname === "/form") {
    response.end(
      '<input id="note"><button id="save" onclick="document.querySelector(\'#result\').textContent=document.querySelector(\'#note\').value">Save</button><output id="result"></output><a id="help" href="/help" target="_blank">Help</a><a id="download" href="/download">Download</a>',
    );
  } else {
    response.end("<h1>Help</h1>");
  }
}

async function main() {
  const home = await mkdtemp(join(tmpdir(), "ego-linux-compare-"));
  const env = {
    ...process.env,
    EGO_LINUX_HOME: join(home, "ego"),
    EGO_BROWSER_STATE_DIR: join(home, "ego-state"),
    EGO_LINUX_HEADLESS: "1",
  };
  const server = createServer(fixture);
  let playwrightServer;
  try {
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${server.address().port}`;
    playwrightServer = await chromium.launchServer({
      executablePath: chromiumBinary(),
      headless: true,
    });
    const endpoint = playwrightServer.wsEndpoint();
    const timings = { ego: [], playwright: [] };
    for (let index = -1; index < RUNS; index += 1) {
      const order =
        index % 2 === 0 ? ["ego", "playwright"] : ["playwright", "ego"];
      for (const driver of order) {
        const saved = join(home, `${driver}-${index}.txt`);
        const started = process.hrtime.bigint();
        if (driver === "ego") {
          await run(process.execPath, [CLI, "nodejs"], {
            env,
            stdin: egoScript(base, saved, index),
          });
        } else {
          await run(process.execPath, [
            fileURLToPath(import.meta.url),
            "--playwright-worker",
            endpoint,
            base,
            saved,
          ]);
        }
        if ((await readFile(saved, "utf8")) !== "workflow complete\n")
          throw new Error(`${driver} download mismatch`);
        if (index >= 0)
          timings[driver].push(Number(process.hrtime.bigint() - started) / 1e6);
      }
    }
    const rows = Object.entries(timings).map(([driver, times]) => {
      times.sort((a, b) => a - b);
      return {
        driver,
        success: `${RUNS}/${RUNS}`,
        p50_ms: Math.round(times[9]),
        p95_ms: Math.round(times[18]),
      };
    });
    console.log(
      JSON.stringify(
        {
          node: process.version,
          chromium: (await run(chromiumBinary(), ["--version"])).trim(),
          playwright: require("playwright-core/package.json").version,
          workflow: "login → form → popup → download",
          runs: RUNS,
          rows,
        },
        null,
        2,
      ),
    );
  } finally {
    await playwrightServer?.close();
    await run(process.execPath, [CLI, "stop"], { env }).catch(() => {});
    await new Promise((done) => server.close(done));
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        await rm(home, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((done) => setTimeout(done, 200));
      }
    }
  }
}

if (process.argv[2] === "--playwright-worker") {
  await playwrightWorker(process.argv[3], process.argv[4], process.argv[5]);
} else {
  await main();
}
