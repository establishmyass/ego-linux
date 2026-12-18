import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sdkOut = process.env.EGO_BROWSER_SDK
  ? dirname(resolve(process.env.EGO_BROWSER_SDK))
  : resolve(repo, "../ego-lite/package/ego-browser/dist/out");
const execFileAsync = promisify(execFile);

test("installer gives a clean home a standalone CLI and SDK", {
  timeout: 60_000,
  skip: !existsSync(join(sdkOut, "index.js")) ? "needs built SDK" : false,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "ego-linux-install-"));
  const data = join(home, "data");
  const env = {
    ...process.env,
    HOME: home,
    EGO_LINUX_HOME: data,
    EGO_LINUX_SDK_OUT: sdkOut,
    EGO_BROWSER_SDK: "",
  };
  delete env.NODE_TEST_CONTEXT;
  const run = async (command, args) => (await execFileAsync(command, args, {
    env, cwd: repo, encoding: "utf8", timeout: 45_000,
  })).stdout;
  try {
    await run("bash", ["scripts/install.sh"]);
    const cli = join(home, ".local/bin/ego-browser");
    assert.equal(readlinkSync(cli), join(data, "runtime/bin/ego-browser"));
    assert.ok(existsSync(join(home, ".agents/skills/ego-browser-linux/SKILL.md")));
    assert.ok(existsSync(join(home, ".codex/skills/ego-browser-linux/SKILL.md")));
    const outputPath = join(home, "doctor.json");
    await run("bash", ["-c", '"$1" doctor > "$2"', "bash", cli, outputPath]);
    const doctorText = readFileSync(outputPath, "utf8");
    assert.ok(doctorText, "doctor returned no output");
    const doctor = JSON.parse(doctorText);
    assert.equal(doctor.sdkBundle, join(data, "runtime/sdk/index.js"));
    assert.equal(doctor.apiGuide, join(data, "runtime/sdk/ego-browser/SKILL.md"));
    assert.equal(await run(cli, ["skill"]), readFileSync(doctor.apiGuide, "utf8"));
    const profileFile = join(data, "profiles/keep.txt");
    mkdirSync(dirname(profileFile), { recursive: true });
    writeFileSync(profileFile, "keep");
    await run("bash", ["scripts/install.sh"]);
    assert.equal(readFileSync(profileFile, "utf8"), "keep");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
