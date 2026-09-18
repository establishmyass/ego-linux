import assert from "node:assert/strict";
import test from "node:test";

import { buildSnapshot, isFastProbe } from "../src/snapshot.js";

function axNode(nodeId, role, name, options = {}) {
  const node = {
    nodeId,
    role: { value: role },
    name: name === undefined ? undefined : { value: name },
    childIds: options.childIds || [],
  };
  if (options.backend !== undefined) node.backendDOMNodeId = options.backend;
  if (options.ignored) node.ignored = true;
  if (options.properties) node.properties = options.properties;
  if (options.value !== undefined) node.value = { value: options.value };
  return node;
}

function frame(frameId, nodes, options = {}) {
  return {
    frameId,
    parentFrameId: options.parentFrameId,
    sessionId: options.sessionId || "main-session",
    standalone: options.standalone === true,
    ax: {
      nodes,
      byId: new Map(nodes.map((node) => [node.nodeId, node])),
      root: nodes[0],
    },
  };
}

function collected(frames, ownerToFrame = new Map()) {
  return {
    frames: new Map(frames.map((entry) => [entry.frameId, entry])),
    ownerToFrame,
  };
}

function text(snapshot) {
  return snapshot.content;
}

test("renders roles, names, refs and href locators", () => {
  const main = frame("F1", [
    axNode(1, "RootWebArea", "Page", { backend: 1, childIds: [2, 4] }),
    axNode(2, "button", "Save", { backend: 2 }),
    axNode(4, "link", "Unique", {
      backend: 4,
      properties: [{ name: "url", value: { value: "https://x.test/a?b=1" } }],
    }),
  ]);
  const result = buildSnapshot(collected([main]), { scope: "full_page" });
  assert.match(text(result), /^root\n  button "Save" \[ref=1, loc=role:button\[name="Save"\]\]\n/);
  assert.match(text(result), /link "Unique" \[ref=2, href=\/a\?b=1, loc=href:\/a\?b=1\]/);
  assert.deepEqual(
    result.refs.map((ref) => [ref.role, ref.name, ref.loc]),
    [
      ["button", "Save", 'role:button[name="Save"]'],
      ["link", "Unique", "href:/a?b=1"],
    ],
  );
});

test("duplicate hrefs are shown but never advertised as a stable locator", () => {
  const main = frame("F1", [
    axNode(1, "RootWebArea", "", { backend: 1, childIds: [2, 3] }),
    axNode(2, "link", "First", {
      backend: 2,
      properties: [{ name: "url", value: { value: "https://x.test/dup" } }],
    }),
    axNode(3, "link", "Second", {
      backend: 3,
      properties: [{ name: "url", value: { value: "https://x.test/dup" } }],
    }),
  ]);
  const result = buildSnapshot(collected([main]), { scope: "full_page" });
  for (const line of text(result).split("\n")) {
    if (!line.includes("dup")) continue;
    assert.match(line, /href=\/dup/);
    assert.ok(!line.includes(", loc="), line);
  }
  assert.equal(result.refs.filter((ref) => ref.loc).length, 0);
});

test("only child-frame refs carry a frameId", () => {
  const main = frame("MAIN", [
    axNode(1, "RootWebArea", "", { backend: 1, childIds: [2, 3] }),
    axNode(2, "button", "Top", { backend: 2 }),
    axNode(3, "Iframe", "Frame", { backend: 3 }),
  ]);
  const child = frame(
    "CHILD",
    [
      axNode(1, "RootWebArea", "", { backend: 50, childIds: [2] }),
      axNode(2, "button", "Inside", { backend: 51 }),
    ],
    { parentFrameId: "MAIN", standalone: true, sessionId: "oopif" },
  );
  const result = buildSnapshot(
    collected([main, child], new Map([[3, "CHILD"]])),
    { scope: "full_page" },
  );
  const content = text(result);
  assert.match(content, /iframe "Frame" \[ref=2/);
  assert.match(content, /root\n {6}button "Inside" \[ref=3/);
  const byName = new Map(result.refs.map((ref) => [ref.name, ref]));
  assert.equal(byName.get("Top").frameId, undefined);
  assert.equal(byName.get("Inside").frameId, "CHILD");
});

test("viewport filtering prunes offscreen subtrees but keeps visible text", () => {
  const main = frame("F1", [
    axNode(1, "RootWebArea", "", { backend: 1, childIds: [2, 3] }),
    axNode(2, "button", "Visible", { backend: 2 }),
    axNode(3, "button", "Offscreen", { backend: 3, childIds: [4] }),
    axNode(4, "StaticText", "Offscreen", {}),
  ]);
  main.sessionId = "main-session";
  const result = buildSnapshot(
    collected([main]),
    { scope: "only_within_viewport" },
    {
      filter: true,
      visibleBySession: new Map([["main-session", new Set([1, 2])]]),
      filterableFrames: new Set(["F1"]),
    },
  );
  const content = text(result);
  assert.match(content, /button "Visible"/);
  assert.ok(!content.includes("Offscreen"), content);
});

test("subtree rendering starts at the requested backend node", () => {
  const main = frame("F1", [
    axNode(1, "RootWebArea", "", { backend: 1, childIds: [2, 3] }),
    axNode(2, "button", "First", { backend: 2 }),
    axNode(3, "button", "Second", { backend: 3 }),
  ]);
  const result = buildSnapshot(collected([main]), { scope: "subtree", root: 3 });
  assert.match(text(result), /^button "Second" \[ref=1/);
  assert.ok(!text(result).includes("First"));
});

test("focusable named containers get refs, static text children dedupe", () => {
  const main = frame("F1", [
    axNode(1, "RootWebArea", "", { backend: 1, childIds: [2] }),
    axNode(2, "dialog", "Edit saved link", {
      backend: 2,
      childIds: [3],
      properties: [{ name: "focusable", value: { value: true } }],
    }),
    axNode(3, "StaticText", "Edit saved link", {}),
  ]);
  const result = buildSnapshot(collected([main]), { scope: "full_page" });
  assert.match(text(result), /dialog "Edit saved link" \[ref=1/);
  const nameLines = text(result)
    .split("\n")
    .filter((line) => line.includes("Edit saved link"));
  assert.equal(nameLines.length, 1, text(result));
});

test("field state prints value and checked metadata", () => {
  const main = frame("F1", [
    axNode(1, "RootWebArea", "", { backend: 1, childIds: [2, 3, 4] }),
    axNode(2, "textbox", "Email", { backend: 2, value: "a@b.c" }),
    axNode(3, "checkbox", "Agree", {
      backend: 3,
      properties: [{ name: "checked", value: { value: "true" } }],
    }),
    axNode(4, "combobox", "Month", { backend: 4, value: "Feb" }),
  ]);
  const result = buildSnapshot(collected([main]), { scope: "full_page" });
  const content = text(result);
  assert.match(content, /textbox "Email" \[ref=1, value="a@b\.c", loc=/);
  assert.match(content, /checkbox "Agree" \[ref=2, checked=true, loc=/);
  assert.match(content, /combobox "Month" \[ref=3, value="Feb", loc=/);
  assert.equal(result.refs[0].value, "a@b.c");
  assert.equal(result.refs[1].checked, "true");
});

test("fast probe short-circuit covers the control probe", () => {
  assert.equal(isFastProbe(1), true);
  assert.equal(isFastProbe(4000), false);
});
