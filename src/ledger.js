/**
 * Adopt the harness page ledger after a Space is revived.
 *
 * The harness keeps `p1, p2, … → targetId` outside the bridge, scoped to a
 * "browser instance" (on macOS the long-lived launcher). When the browser
 * restarts, our Space revives with restored tabs but the harness sees a new
 * instance and drops the old labels, so `taskSpace(name).page('p1')` fails.
 * Rewriting the ledger to point at the restored tabs keeps that promise.
 *
 * The shape mirrors `PageLedgerStore`'s own output; if the harness ever
 * rejects it (`validateLedger`), it simply resets the ledger as before.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Prefix the harness applies to its browser-instance id. */
export const HARNESS_INSTANCE_PREFIX = "browser-host:";

export function harnessStateDir() {
  return (
    process.env.EGO_BROWSER_STATE_DIR ||
    join(homedir(), ".ego-browser", "state")
  );
}

/**
 * Browser instance the harness ledger currently belongs to, or null when there
 * is no readable ledger. A mismatch (or a missing file) means the labels point
 * at pages this browser no longer has.
 */
export function ledgerInstanceKey(spaceId) {
  try {
    const parsed = JSON.parse(
      readFileSync(join(harnessStateDir(), `space-${spaceId}.json`), "utf8"),
    );
    return typeof parsed?.browserInstanceId === "string"
      ? parsed.browserInstanceId
      : null;
  } catch {
    return null;
  }
}

export function adoptSpaceLedger({ spaceId, instanceKey, tabs = [] }) {
  if (!Number.isInteger(spaceId) || !instanceKey) return false;
  const pages = {};
  const usedLabels = [];
  for (const tab of tabs) {
    if (typeof tab?.targetId !== "string" || tab.targetId.length === 0) continue;
    const label = `p${usedLabels.length + 1}`;
    pages[label] = { targetId: tab.targetId, openedBy: "agent" };
    usedLabels.push(label);
  }
  if (usedLabels.length === 0) return false;
  const ledger = {
    browserInstanceId: `${HARNESS_INSTANCE_PREFIX}${instanceKey}`,
    spaceId,
    nextLabel: usedLabels.length + 1,
    usedLabels,
    releasedLabels: [],
    initialized: true,
    userControlPending: false,
    unmanagedTargets: {},
    pages,
  };
  const path = join(harnessStateDir(), `space-${spaceId}.json`);
  const temp = `${path}.${process.pid}.adopt.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`);
    renameSync(temp, path);
    return true;
  } catch {
    return false;
  }
}
