/**
 * Carry the harness page ledger across a browser restart.
 *
 * The harness keeps `p1, p2, … → targetId` outside the bridge, scoped to a
 * "browser instance" (on macOS the long-lived launcher). When the browser
 * restarts, our Space revives with restored tabs under new target ids, and the
 * harness drops the old labels, so `taskSpace(name).page('p1')` fails.
 *
 * The ledger is translated, never rebuilt: only target ids and the instance id
 * change. A label must keep naming the same tab, and `openedBy` decides which
 * tabs `task.finish()` may close, so guessing it could close a user's tab. A
 * Space without a ledger stays without one, because the harness then treats
 * its tabs as possibly the user's.
 */
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Prefix the harness applies to its browser-instance id. */
const HARNESS_INSTANCE_PREFIX = "browser-host:";

export function harnessStateDir() {
  return (
    process.env.EGO_BROWSER_STATE_DIR ||
    join(homedir(), ".ego-browser", "state")
  );
}

/**
 * The Space's most recently written ledger. The pinned SDK keeps one
 * `space-<id>.json`; later ones write `space-<id>@<instance>.<n>.json`, a new
 * set per browser instance.
 */
function latestLedger(spaceId) {
  const dir = harnessStateDir();
  const pattern = new RegExp(`^space-${spaceId}(@[\\w-]+(\\.\\d+)?)?\\.json$`);
  let names;
  try {
    names = readdirSync(dir).filter((name) => pattern.test(name));
  } catch {
    return null;
  }
  const newestFirst = names
    .map((name) => join(dir, name))
    .map((path) => ({
      path,
      mtimeMs: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0,
    }))
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const { path } of newestFirst) {
    try {
      const ledger = JSON.parse(readFileSync(path, "utf8"));
      if (ledger?.pages) return { path, ledger };
    } catch {
      // Superseded or still being written by another process: try the one before.
    }
  }
  return null;
}

/**
 * Point the ledger at the restored tabs and at the running browser. `tabs` are
 * the Space's registry records, whose `formerIds` list the ids each tab had
 * before earlier restarts. Does nothing when the ledger is already current.
 */
export function carryLedger({ spaceId, instanceKey, tabs = [] }) {
  if (!Number.isInteger(spaceId) || !instanceKey) return false;
  const found = latestLedger(spaceId);
  if (!found) return false;
  const { ledger } = found;
  const browserInstanceId = `${HARNESS_INSTANCE_PREFIX}${instanceKey}`;
  const renamed = new Map(
    tabs.flatMap((tab) => (tab.formerIds || []).map((id) => [id, tab.targetId])),
  );
  const pages = Object.entries(ledger.pages);
  const unmanaged = Object.entries(ledger.unmanagedTargets || {});
  const sameInstance = ledger.browserInstanceId === browserInstanceId;
  if (
    sameInstance &&
    !pages.some(([, page]) => renamed.has(page.targetId)) &&
    !unmanaged.some(([id]) => renamed.has(id))
  ) {
    return false;
  }

  // A tab that could not be restored keeps its dead id: the harness drops it
  // on its next look at the tab list and reports the label as closed.
  const current = (id) => renamed.get(id) ?? id;
  const next = {
    ...ledger,
    browserInstanceId,
    unmanagedTargets: Object.fromEntries(
      unmanaged.map(([id, openedBy]) => [current(id), openedBy]),
    ),
    ...(ledger.retainedTargets
      ? { retainedTargets: ledger.retainedTargets.map(current) }
      : {}),
    // Element refs stay: the harness compares their document and answers
    // "Stale ref", while a restarted numbering would hand out used ids again.
    pages: Object.fromEntries(
      pages.map(([label, page]) => [
        label,
        { ...page, targetId: current(page.targetId) },
      ]),
    ),
  };
  // Every SDK version reads the plain name for an instance it has no file for.
  const path = sameInstance
    ? found.path
    : join(harnessStateDir(), `space-${spaceId}.json`);
  const temp = `${path}.${process.pid}.carry.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, path);
    return true;
  } catch {
    return false;
  }
}
