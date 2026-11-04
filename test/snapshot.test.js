import assert from "node:assert/strict";
import test from "node:test";

import { buildSnapshot, collectAccessibility, isFastProbe } from "../src/snapshot.js";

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

test("failed frame collection detaches every session it opened", async () => {
  for (const failingTarget of ["MAIN", "CHILD"]) {
    const attached = [];
    const detached = [];
    const cdp = {
      async attach(targetId) { attached.push(targetId); return targetId; },
      async detach(sessionId) { detached.push(sessionId); },
      async send(method, params, sessionId) {
        if (method === "Target.getTargets") return { targetInfos: [
          { targetId: "MAIN", type: "page", browserContextId: "space" },
          { targetId: "CHILD", type: "iframe", browserContextId: "space" },
        ] };
        assert.equal(method, "Page.getFrameTree");
        if (sessionId === failingTarget) throw new Error("frame was destroyed");
        return { frameTree: { frame: { id: "MAIN" },
          childFrames: [{ frame: { id: "CHILD" } }],
        } };
      },
    };
    await assert.rejects(collectAccessibility(cdp, "MAIN"), /frame was destroyed/);
    assert.deepEqual(detached, attached);
  }
});

test("frame discovery admits only descendants of the selected page", async () => {
  for (const contextId of ["space", undefined]) {
    const targets = [
      { targetId: "MAIN", type: "page", browserContextId: contextId },
      { targetId: "CHILD", type: "iframe", browserContextId: contextId },
      { targetId: "ORPHAN", type: "iframe", browserContextId: contextId, parentId: "OTHER-PAGE" },
      { targetId: "UNKNOWN", type: "iframe", browserContextId: contextId },
      { targetId: "FOREIGN", type: "iframe", browserContextId: "other-space" },
    ];
    const parents = { CHILD: "MAIN", ORPHAN: "OTHER-PAGE", FOREIGN: "OTHER-PAGE" };
    const attached = [];
    const detached = [];
    const axReads = [];
    const cdp = {
      async attach(id) { attached.push(id); return id; },
      async detach(id) { detached.push(id); },
      async send(method, params, sessionId) {
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Page.getFrameTree") return {
          frameTree: { frame: { id: sessionId, parentId: parents[sessionId] } },
        };
        if (method === "DOM.getFrameOwner") return { backendNodeId: 7 };
        assert.equal(method, "Accessibility.getFullAXTree");
        axReads.push(sessionId);
        return { nodes: [axNode(1, "RootWebArea", sessionId)] };
      },
    };
    const result = await collectAccessibility(cdp, "MAIN");
    assert.deepEqual([...result.frames.keys()], ["MAIN", "CHILD"]);
    assert.equal(result.frames.get("CHILD").parentFrameId, "MAIN");
    assert.ok(!attached.includes("FOREIGN"));
    assert.deepEqual(axReads.sort(), ["CHILD", "MAIN"]);
    assert.deepEqual(detached.sort(), ["ORPHAN", "UNKNOWN"]);
  }
});

test("frame discovery resolves a deep parent chain in reverse target order", async () => {
  const targets = [{ targetId: "MAIN", type: "page", browserContextId: "space" }];
  for (let depth = 6; depth > 0; depth--) targets.push({
    targetId: `F${depth}`, type: "iframe", browserContextId: "space",
    parentFrameId: depth === 1 ? "MAIN" : `F${depth - 1}`,
  });
  const cdp = {
    async attach(id) { return id; },
    async detach() {},
    async send(method, params, sessionId) {
      if (method === "Target.getTargets") return { targetInfos: targets };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: sessionId } } };
      if (method === "DOM.getFrameOwner") return { backendNodeId: 7 };
      assert.equal(method, "Accessibility.getFullAXTree");
      return { nodes: [axNode(1, "RootWebArea", sessionId)] };
    },
  };
  const result = await collectAccessibility(cdp, "MAIN");
  assert.deepEqual([...result.frames.keys()], ["MAIN", "F1", "F2", "F3", "F4", "F5", "F6"]);
});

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
    collected([main, child], new Map([["MAIN:3", "CHILD"]])),
    { scope: "full_page" },
  );
  const content = text(result);
  assert.match(content, /iframe "Frame" \[ref=2/);
  assert.match(content, /root\n {6}button "Inside" \[ref=3/);
  const byName = new Map(result.refs.map((ref) => [ref.name, ref]));
  assert.equal(byName.get("Top").frameId, undefined);
  assert.equal(byName.get("Inside").frameId, "CHILD");
});

test("nested iframe owners with duplicate backend ids keep their parent frame", () => {
  const main = frame("MAIN", [
    axNode(1, "RootWebArea", "", { childIds: [2] }),
    axNode(2, "Iframe", "Outer", { backend: 3 }),
  ]);
  const child = frame("CHILD", [
    axNode(1, "RootWebArea", "", { childIds: [2, 3] }),
    axNode(2, "button", "Inside outer", { backend: 2 }),
    axNode(3, "Iframe", "Inner", { backend: 3 }),
  ], { parentFrameId: "MAIN" });
  const grandchild = frame("GRANDCHILD", [
    axNode(1, "RootWebArea", "", { childIds: [2] }),
    axNode(2, "button", "Inside inner", { backend: 2 }),
  ], { parentFrameId: "CHILD" });
  const result = buildSnapshot(collected([main, child, grandchild], new Map([
    ["MAIN:3", "CHILD"], ["CHILD:3", "GRANDCHILD"],
  ])));
  assert.deepEqual(result.refs.map(ref => [ref.name, ref.frameId]), [
    ["Outer", undefined], ["Inside outer", "CHILD"],
    ["Inner", "CHILD"], ["Inside inner", "GRANDCHILD"],
  ]);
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

test("subtree roots are resolved within their requested frame", () => {
  const main = frame("MAIN", [
    axNode(1, "RootWebArea", "", { backend: 1, childIds: [2] }),
    axNode(2, "button", "Top", { backend: 3 }),
  ]);
  const child = frame("CHILD", [
    axNode(1, "RootWebArea", "", { backend: 1, childIds: [2] }),
    axNode(2, "button", "Inside", { backend: 3 }),
  ], { parentFrameId: "MAIN" });
  const trees = collected([main, child]);
  const result = buildSnapshot(trees, {
    scope: "subtree", root: 3, frameId: "CHILD",
  });
  assert.match(result.content, /^button "Inside"/);
  assert.equal(result.refs[0].frameId, "CHILD");
  assert.throws(() => buildSnapshot(trees, {
    scope: "subtree", root: 3, frameId: "MISSING",
  }), error => error.error_code === "EGO_INVALID_ARGUMENT" && /frameId was not found/.test(error.message));
});

test("subtree roots prefer the main document and reject ambiguous child matches", () => {
  const child = frame("CHILD", [axNode(1, "button", "Child", { backend: 3 })],
    { parentFrameId: "MAIN" });
  const sibling = frame("SIBLING", [axNode(1, "button", "Sibling", { backend: 3 })],
    { parentFrameId: "MAIN" });
  const main = frame("MAIN", [axNode(1, "button", "Main", { backend: 3 })]);
  assert.match(buildSnapshot(collected([child, sibling, main]), {
    scope: "subtree", root: 3,
  }).content, /^button "Main"/);
  assert.throws(() => buildSnapshot(collected([child, sibling]), {
    scope: "subtree", root: 3,
  }), error => error.error_code === "EGO_INVALID_ARGUMENT" && /matched multiple nodes/.test(error.message));
  assert.throws(() => buildSnapshot(collected([main]), {
    scope: "subtree", root: 99,
  }), error => error.error_code === "EGO_INVALID_ARGUMENT" && /was not found in the page content/.test(error.message));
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
