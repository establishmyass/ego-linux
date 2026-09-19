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
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "src", "cli.js");
const ENV = { ...process.env, EGO_LINUX_HEADLESS: "1" };
const wantCold = process.argv.includes("--cold");

function runCli(script, { capture = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "nodejs"], { env: ENV });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(out || `exit ${code}`)),
    );
    if (capture) child.stdin.end(script);
    else child.stdin.end();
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

async function report(label, script, runs = 5) {
  const times = [];
  for (let index = 0; index < runs; index += 1) times.push(await wall(script));
  times.sort((left, right) => left - right);
  const median = times[Math.floor(times.length / 2)];
  console.log(
    `${label.padEnd(38)} min ${String(Math.round(times[0])).padStart(4)} ms   median ${String(
      Math.round(median),
    ).padStart(4)} ms`,
  );
}

const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html" });
  response.end("<!doctype html><h1>bench</h1><button>go</button>");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${server.address().port}/`;

// Start from a clean Space: the harness's per-Space page budget would otherwise
// fail a repeated bench run.
await runCli('await completeTaskSpace("bench", { keep: false }).catch(() => {})').catch(
  () => {},
);

console.log("per-invocation wall clock (process + SDK + bridge)");
await report("ego-browser -e 0", "0");
await report(
  "taskSpace + snapshot",
  `const t = await taskSpace("bench"); const p = t.page("p1"); await p.snapshot({ scope: "full_page" });`,
);
await report(
  "taskSpace + goto + snapshot",
  `const t = await taskSpace("bench"); const p = t.page("p1"); await p.goto(${JSON.stringify(url)}, { timeout: 30000 }); await p.snapshot({ scope: "full_page" });`,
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
for (const line of stages.split("\n").filter((entry) => entry.startsWith("STAGE|"))) {
  const [, label, ms] = line.split("|");
  console.log(`${label.padEnd(38)} ${Number(ms).toFixed(1).padStart(7)} ms`);
}

if (wantCold) {
  console.log("\ncold run (browser stopped first)");
  await runCli("", { capture: false }).catch(() => {});
  await new Promise((done) => {
    const child = spawn(process.execPath, [CLI, "stop"], { env: ENV });
    child.on("close", done);
  });
  const started = process.hrtime.bigint();
  await runCli(
    `const t = await taskSpace("bench"); const p = t.page("p1"); await p.goto(${JSON.stringify(url)}, { timeout: 30000 });`,
  );
  console.log(
    `launch + goto + snapshot${" ".repeat(18)} ${String(
      Math.round(Number(process.hrtime.bigint() - started) / 1e6),
    ).padStart(4)} ms`,
  );
}

await runCli('await completeTaskSpace("bench", { keep: false }).catch(() => {})').catch(
  () => {},
);
server.close();
process.exit(0);
