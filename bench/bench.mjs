#!/usr/bin/env node
/**
 * Latency baseline for the Linux bridge.
 *
 *   npm run bench            # warm browser, all sections
 *   npm run bench -- --cold  # also stop the browser and measure a cold run
 *
 * Everything runs headless; the numbers are for comparing this checkout against
 * itself over time, not against another machine.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { chromiumBinary } from "../src/chromium.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "src", "cli.js");
const home = await mkdtemp(join(tmpdir(), "ego-linux-bench-"));
const ENV = {
  ...process.env,
  EGO_LINUX_HOME: home,
  EGO_BROWSER_STATE_DIR: join(home, "sdk-state"),
  EGO_LINUX_HEADLESS: "1",
};
const wantCold = process.argv.includes("--cold");

function runCli(script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "nodejs"], { env: ENV });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(out || `exit ${code}`)),
    );
    child.stdin.end(script);
  });
}

function wall(script) {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    runCli(script).then(
      () => resolve(Number(process.hrtime.bigint() - started) / 1e6),
      reject,
    );
  });
}

function stopBrowser() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "stop"], { env: ENV });
    child.on("error", reject);
    child.on("close", resolve);
  });
}

async function report(label, script, runs = 20, beforeRun = async () => {}) {
  const times = [];
  for (let index = 0; index < runs; index += 1) {
    await beforeRun();
    times.push(await wall(script));
  }
  times.sort((left, right) => left - right);
  const p50 = times[Math.ceil(times.length * 0.5) - 1];
  const p95 = times[Math.ceil(times.length * 0.95) - 1];
  console.log(
    `${label.padEnd(38)} ${runs}/${runs} success   p50 ${Math.round(p50)} ms   p95 ${Math.round(p95)} ms`,
  );
}

const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html" });
  response.end(
    "<!doctype html><h1>bench</h1><button onclick=\"document.querySelector('h1').textContent='done'\">go</button>",
  );
});
try {
  const browserVersion = await new Promise((resolve, reject) => {
    const child = spawn(chromiumBinary(), ["--version"]);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(output.trim())
        : reject(new Error("chromium --version failed")),
    );
  });
  console.log(`runtime: ${process.version}, ${browserVersion}`);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // Start from a clean Space: the harness's per-Space page budget would otherwise
  // fail a repeated bench run.
  await runCli(
    'await completeTaskSpace("bench", { keep: false }).catch(() => {})',
  ).catch(() => {});

  console.log("per-invocation wall clock (process + SDK + bridge)");
  await report("ego-browser -e 0", "0");
  await report(
    "taskSpace + snapshot",
    `const t = await taskSpace("bench"); const p = t.page("p1"); await p.snapshot({ scope: "full_page" });`,
  );
  await report(
    "taskSpace + goto + snapshot",
    `const t = await taskSpace("bench"); const p = t.page("p1"); await p.goto(${JSON.stringify(url)}, { timeout: 30000 }); if (!(await p.snapshot({ scope: "full_page" })).includes("bench")) throw Error("snapshot failed");`,
  );
  await report(
    "workflow: goto + click + snapshot",
    `const t = await taskSpace("bench"); const p = t.page("p1"); await p.goto(${JSON.stringify(url)}, { timeout: 30000 }); await p.click("button"); if (!(await p.snapshot()).includes("done")) throw Error("workflow failed");`,
  );
  await report(
    "newPage (createTab, then close)",
    `const t = await taskSpace("bench"); const p = await t.newPage(); await p.close();`,
  );

  console.log("\nin-process stages (one warm process)");
  const stages = await runCli(`
  const mark = (label, started) => console.log("STAGE|" + label + "|" + (performance.now() - started).toFixed(1));
  let t = performance.now();
  const task = await taskSpace("bench");
  mark("taskSpace", t);
  const page = task.page("p1");
  t = performance.now();
  await page.goto(${JSON.stringify(url)}, { timeout: 30000 });
  mark("goto", t);
  t = performance.now();
  await page.snapshot({ scope: "full_page" });
  mark("snapshot", t);
  t = performance.now();
  await page.evaluate(() => {
    const big = "x".repeat(4096);
    for (let i = 0; i < 400; i++) localStorage.setItem("k" + i, big + i);
    for (let i = 0; i < 300; i++) sessionStorage.setItem("s" + i, big + i);
    return [localStorage.length, sessionStorage.length];
  });
  mark("seed 2.8MB storage", t);
  t = performance.now();
  await page.snapshot({ scope: "full_page" });
  mark("snapshot with 2.8MB storage", t);
  t = performance.now();
  await page.snapshot({ scope: "full_page" });
  mark("snapshot with storage (throttled)", t);
  t = performance.now();
  const extra = await task.newPage();
  mark("newPage", t);
  await extra.close();
  t = performance.now();
  await listTaskSpaces();
  mark("listTaskSpaces", t);
`);
  for (const line of stages
    .split("\n")
    .filter((entry) => entry.startsWith("STAGE|"))) {
    const [, label, ms] = line.split("|");
    console.log(`${label.padEnd(38)} ${Number(ms).toFixed(1).padStart(7)} ms`);
  }

  if (wantCold) {
    console.log("\ncold browser (stopped before each run)");
    await report(
      "launch + goto + snapshot",
      `const t = await taskSpace("bench"); const p = t.page("p1"); await p.goto(${JSON.stringify(url)}, { timeout: 30000 }); if (!(await p.snapshot()).includes("bench")) throw Error("cold snapshot failed");`,
      20,
      stopBrowser,
    );
  }

  await runCli(
    'await completeTaskSpace("bench", { keep: false }).catch(() => {})',
  ).catch(() => {});
} finally {
  await stopBrowser();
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
