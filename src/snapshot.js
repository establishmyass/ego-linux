/**
 * Semantic page snapshot.
 *
 * ego lite implements this inside its patched Chromium. The native contract the
 * agent harness consumes is:
 *
 *   { content: string, refs: [{ refId, backendNodeId, role, name, loc?, frameId? }] }
 *
 * `content` is a two-space indented tree. A line is
 * `role "name" [ref=N, loc=role:button[name="Sign in"]]`, `root` marks a
 * document, and cross-origin frames render as `iframe ...` + nested `root`.
 * `compactSnapshotContent` / `rewriteSnapshotRefIds` in the harness parse this,
 * and `element-resolver` re-resolves `loc=role:...` through
 * `Accessibility.getFullAXTree`, so both halves read the same AX data.
 */
const ROLE_ALIASES = new Map([
  ["rootwebarea", "root"],
  ["statictext", "text"],
  ["listboxoption", "option"],
  ["textfield", "textbox"],
]);

const VALUE_ROLES = new Set([
  "combobox",
  "searchbox",
  "slider",
  "spinbutton",
  "textbox",
]);

const STRUCTURAL_ROLES = new Set([
  "generic",
  "inlinetextbox",
  "none",
  "presentation",
]);

const ACTIONABLE_ROLES = new Set([
  "button",
  "checkbox",
  "colorwell",
  "combobox",
  "iframe",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

const FAST_PROBE_LENGTH = 8;

function isActionableRole(role) {
  return ACTIONABLE_ROLES.has(role);
}

/**
 * Render a snapshot from an already-collected accessibility tree.
 * `spec` is `{ scope, root, frameId }`; the caller decides which frames to render.
 */
export function buildSnapshot(collected, spec = {}, options = {}) {
  const ctx = {
    frames: collected.frames,
    ownerToFrame: collected.ownerToFrame,
    visibleBySession: options.visibleBySession || new Map(),
    filterableFrames: options.filterableFrames || new Set(),
    filtering: options.filter === true,
    interactiveOnly: options.interactiveOnly === true,
    wantLocator:
      options.includeStableLocator !== false ||
      options.includeActionMarks === true,
    hrefsByFrame: collectLinkHrefs(collected),
    refs: [],
    lines: [],
    visited: new Set(),
    visibleCache: new Map(),
  };

  if (spec.scope === "subtree" && spec.root !== undefined) {
    const found = findAxNodeByBackendId(collected, spec.root, spec.frameId);
    if (!found) {
      throw subtreeArgumentError("Snapshot subtree root was not found in the page content.");
    }
    renderNode(ctx, found.node, found.frame.frameId, 0, false);
  } else {
    for (const frame of collected.frames.values()) {
      if (frame.parentFrameId) continue;
      renderRoot(ctx, frame.frameId);
    }
  }

  return {
    content: ctx.lines.length ? `${ctx.lines.join("\n")}\n` : "",
    refs: ctx.refs,
  };
}

function renderRoot(ctx, frameId) {
  const frame = ctx.frames.get(frameId);
  if (!frame?.ax?.root) return;
  ctx.lines.push("root");
  for (const child of childrenOf(frame.ax, frame.ax.root)) {
    renderNode(ctx, child, frameId, 1, false);
  }
}

function renderNode(ctx, node, frameId, depth, interactiveAncestor) {
  if (!node) return;
  // AX node ids are only unique inside one document; the same number can exist
  // in the parent frame and an iframe, so the visited set is frame-scoped.
  const visitKey = `${frameId}:${node.nodeId}`;
  if (ctx.visited.has(visitKey)) return;
  ctx.visited.add(visitKey);

  const frame = ctx.frames.get(frameId);
  if (!frame) return;

  const childFrameId = frameForOwner(ctx, node, frameId);
  if (childFrameId && childFrameId !== frameId) {
    // An offscreen iframe takes its whole subtree out of a viewport snapshot.
    if (!isVisible(ctx, frameId, node)) return;
    const name = cleanName(nameString(node));
    const ref = registerRef(ctx, node, "iframe", name, frameId);
    ctx.lines.push(indent(depth) + line("iframe", name, ref));
    ctx.lines.push(indent(depth + 1) + "root");
    renderFrame(ctx, childFrameId, depth + 2, false);
    return;
  }

  const children = childrenOf(frame.ax, node);
  if (node.ignored) {
    for (const child of children) {
      renderNode(ctx, child, frameId, depth, interactiveAncestor);
    }
    return;
  }

  const axRole = normalizeRole(roleString(node));
  if (STRUCTURAL_ROLES.has(axRole)) {
    for (const child of children) {
      renderNode(ctx, child, frameId, depth, interactiveAncestor);
    }
    return;
  }

  if (!isVisible(ctx, frameId, node)) return;

  // Refs are handles for action. ego lite publishes them for anything the user
  // could operate: the actionable roles plus every focusable AX node (a
  // tabindex container is a valid subtree root, for example).
  const actionable = isRefNode(node, axRole);
  const interactive = interactiveAncestor || actionable;
  if (
    ctx.interactiveOnly &&
    !interactive &&
    !hasActionableDescendant(ctx, frame, node)
  ) {
    return;
  }

  const name = cleanName(nameString(node));
  const isText = axRole === "text";
  const ref = actionable ? registerRef(ctx, node, axRole, name, frameId) : null;

  if (!ctx.interactiveOnly || actionable) {
    if (axRole === "root") {
      if (!interactiveAncestor) ctx.lines.push(indent(depth) + "root");
    } else if (isText) {
      if (name) ctx.lines.push(indent(depth) + line("text", name, null));
    } else if (name || ref) {
      ctx.lines.push(indent(depth) + line(axRole, name, ref));
    }
  }

  const childDepth =
    ctx.interactiveOnly && !actionable && axRole !== "root" ? depth : depth + 1;
  for (const child of children) {
    if (name && isTextNode(child) && cleanName(nameString(child)) === name) {
      continue;
    }
    renderNode(ctx, child, frameId, childDepth, interactive);
  }
}

function renderFrame(ctx, frameId, depth, interactiveAncestor) {
  const frame = ctx.frames.get(frameId);
  if (!frame?.ax?.root) return;
  for (const child of childrenOf(frame.ax, frame.ax.root)) {
    renderNode(ctx, child, frameId, depth, interactiveAncestor);
  }
}

function childrenOf(ax, node) {
  if (!ax || !node) return [];
  return (node.childIds || [])
    .map((childId) => ax.byId.get(childId))
    .filter(Boolean);
}

function isTextNode(node) {
  return normalizeRole(roleString(node)) === "text";
}

function isRefNode(node, role) {
  if (role === "root" || role === "text") return false;
  if (isActionableRole(role)) return true;
  for (const property of node.properties || []) {
    if (property?.name === "focusable" && property.value?.value === true) {
      return true;
    }
  }
  return false;
}

function hasActionableDescendant(ctx, frame, node, seen = new Set()) {
  for (const child of childrenOf(frame.ax, node)) {
    if (seen.has(child.nodeId)) continue;
    seen.add(child.nodeId);
    if (isActionableRole(normalizeRole(roleString(child)))) return true;
    if (frameForOwner(ctx, child, frame.frameId)) return true;
    if (hasActionableDescendant(ctx, frame, child, seen)) return true;
  }
  return false;
}

function frameForOwner(ctx, node, frameId) {
  if (node.backendDOMNodeId === undefined) return null;
  return ctx.ownerToFrame.get(`${frameId}:${node.backendDOMNodeId}`) || null;
}

function isVisible(ctx, frameId, node) {
  if (!ctx.filtering || !ctx.filterableFrames.has(frameId)) return true;
  const frame = ctx.frames.get(frameId);
  const visible = frame ? ctx.visibleBySession.get(frame.sessionId) : null;
  if (!visible || visible.size === 0) return true;
  if (node.backendDOMNodeId === undefined) return true;
  if (visible.has(node.backendDOMNodeId)) return true;
  return subtreeHasVisibleElement(ctx, frame, node);
}

/** A zero-sized wrapper with visible children must not be pruned. */
function subtreeHasVisibleElement(ctx, frame, node) {
  const cacheKey = `${frame.frameId}:${node.nodeId}`;
  if (ctx.visibleCache.has(cacheKey)) return ctx.visibleCache.get(cacheKey);
  ctx.visibleCache.set(cacheKey, false);
  const visible = ctx.visibleBySession.get(frame.sessionId);
  for (const child of childrenOf(frame.ax, node)) {
    if (
      child.backendDOMNodeId !== undefined &&
      visible?.has(child.backendDOMNodeId)
    ) {
      ctx.visibleCache.set(cacheKey, true);
      return true;
    }
    if (subtreeHasVisibleElement(ctx, frame, child)) {
      ctx.visibleCache.set(cacheKey, true);
      return true;
    }
  }
  return false;
}

function registerRef(ctx, node, role, name, frameId) {
  if (node.backendDOMNodeId === undefined || node.backendDOMNodeId === null) {
    return null;
  }
  const frame = ctx.frames.get(frameId);
  const ref = {
    refId: ctx.refs.length + 1,
    backendNodeId: node.backendDOMNodeId,
    role,
    name,
    // The harness treats a missing frameId as "the page document"; only refs
    // inside child frames carry one.
    ...(frame?.parentFrameId ? { frameId } : {}),
  };
  if (ctx.wantLocator) {
    const href = ctx.hrefsByFrame.get(frameId)?.byNode.get(node.nodeId);
    if (typeof href === "string" && href.length > 0) {
      ref.href = href;
      const unique = ctx.hrefsByFrame.get(frameId).counts.get(href) === 1;
      if (unique) ref.loc = `href:${href}`;
    } else if (name && role !== "generic" && role !== "none") {
      ref.loc = `role:${role}[name=${JSON.stringify(name)}]`;
    }
  }
  // Current field state belongs in the snapshot: without it an agent has to
  // spend an evaluate() call to learn what a form already contains. Chromium
  // masks password fields, so their value is safe to print.
  const value = valueOfNode(node, role);
  if (value !== undefined) ref.value = value;
  const checked = checkedOfNode(node);
  if (checked !== undefined) ref.checked = checked;
  ctx.refs.push(ref);
  return ref;
}

function valueOfNode(node, role) {
  if (!VALUE_ROLES.has(role)) return undefined;
  const raw = node.value?.value;
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return typeof raw === "string" ? raw : undefined;
}

function checkedOfNode(node) {
  for (const property of node.properties || []) {
    if (property?.name !== "checked") continue;
    const value = property.value?.value;
    if (value === undefined || value === null || value === "") continue;
    return String(value);
  }
  return undefined;
}

/** Href locators are only stable when one link in the frame owns the target. */
function collectLinkHrefs(collected) {
  const byFrame = new Map();
  for (const frame of collected.frames.values()) {
    if (!frame.ax) continue;
    const counts = new Map();
    const byNode = new Map();
    for (const node of frame.ax.nodes) {
      if (normalizeRole(roleString(node)) !== "link") continue;
      const href = hrefOfNode(node);
      if (!href) continue;
      byNode.set(node.nodeId, href);
      counts.set(href, (counts.get(href) || 0) + 1);
    }
    byFrame.set(frame.frameId, { counts, byNode });
  }
  return byFrame;
}

function hrefOfNode(node) {
  for (const property of node.properties || []) {
    if (property?.name !== "url") continue;
    const value = property.value?.value;
    if (typeof value !== "string" || value.length === 0) continue;
    try {
      const url = new URL(value);
      return `${url.pathname}${url.search}`;
    } catch {
      return value;
    }
  }
  return null;
}

function line(role, name, ref) {
  const parts = [role];
  if (name) parts.push(JSON.stringify(name));
  if (ref) {
    const metadata = [`ref=${ref.refId}`];
    if (ref.href) metadata.push(`href=${ref.href}`);
    if (ref.value !== undefined) metadata.push(`value=${JSON.stringify(ref.value)}`);
    if (ref.checked !== undefined) metadata.push(`checked=${ref.checked}`);
    if (ref.loc) metadata.push(`loc=${ref.loc}`);
    parts.push(`[${metadata.join(", ")}]`);
  }
  return parts.join(" ");
}

function indent(depth) {
  return "  ".repeat(depth);
}

function roleString(node) {
  return typeof node?.role?.value === "string" ? node.role.value : "";
}

function nameString(node) {
  return typeof node?.name?.value === "string" ? node.name.value : "";
}

function normalizeRole(value) {
  const role = String(value || "").toLowerCase();
  return ROLE_ALIASES.get(role) || role;
}

function cleanName(value) {
  return String(value ?? "")
    .replace(/[\s\u00a0]+/g, " ")
    .trim();
}

/**
 * Collect the AX tree of a target plus every frame in it, and remember which AX
 * node owns each child frame so iframe content can be grafted back in place.
 * OOPIFs are reached through their own target; same-process frames through the
 * `frameId` parameter of the parent's session.
 */
export async function collectAccessibility(internalCdp, targetId) {
  const { targetInfos = [] } = await internalCdp.send("Target.getTargets");
  const mainInfo = targetInfos.find((info) => info.targetId === targetId);
  const contextId = mainInfo?.browserContextId;
  const iframeTargets = targetInfos.filter(
    (info) =>
      info.type === "iframe" &&
      info.browserContextId === contextId,
  );
  const standaloneFrames = new Set(targetInfos
    .filter(info => info.type === "iframe")
    .map(info => info.targetId));
  const attached = [];
  const mainSessionId = await internalCdp.attach(targetId);
  attached.push(mainSessionId);

  try {
    const loadTree = async (sessionId, frameId) => {
      try {
        const { nodes = [] } = await internalCdp.send(
          "Accessibility.getFullAXTree",
          frameId ? { frameId } : {},
          sessionId,
        );
        if (nodes.length === 0) return null;
        return {
          nodes,
          byId: new Map(nodes.map((node) => [node.nodeId, node])),
          root: nodes[0],
        };
      } catch {
        return null;
      }
    };

    const tree = (await internalCdp.send("Page.getFrameTree", {}, mainSessionId))
      .frameTree;
    const rootFrameId = tree.frame.id;

    const frames = new Map();
    const walk = async (sessionId, node, parentFrameId) => {
      const frameId = node.frame.id;
      const standalone = frameId !== rootFrameId && standaloneFrames.has(frameId);
      const frame = { frameId, parentFrameId, sessionId, standalone, ax: null };
      frames.set(frameId, frame);
      for (const child of node.childFrames || []) {
        const childId = child.frame.id;
        if (standaloneFrames.has(childId)) {
          const childSessionId = await internalCdp.attach(childId);
          attached.push(childSessionId);
          const childTree = (
            await internalCdp.send("Page.getFrameTree", {}, childSessionId)
          ).frameTree;
          await walk(childSessionId, childTree, frameId);
        } else {
          await walk(sessionId, child, frameId);
        }
      }
    };
    await walk(mainSessionId, tree, undefined);

    // A cross-process frame is not always listed in its parent's frame tree, so
    // pick up iframe targets the tree walk missed and graft them in place. Only
    // frames whose parent chain reaches this page are admitted, which keeps
    // iframes from other tabs in the same Space out of the snapshot.
    let pending = iframeTargets.filter(info => !frames.has(info.targetId));
    while (pending.length > 0) {
      const next = [];
      let attachedAny = false;
      for (const info of pending) {
        if (frames.has(info.targetId)) continue;
        let parentFrameId = info.parentFrameId;
        if (
          parentFrameId !== undefined &&
          parentFrameId !== rootFrameId &&
          !frames.has(parentFrameId)
        ) {
          next.push(info);
          continue;
        }
        try {
          const childSessionId = await internalCdp.attach(info.targetId);
          attached.push(childSessionId);
          const childTree = (
            await internalCdp.send("Page.getFrameTree", {}, childSessionId)
          ).frameTree;
          parentFrameId = childTree.frame.parentId ?? parentFrameId;
          if (!parentFrameId || !frames.has(parentFrameId)) {
            await internalCdp.detach(childSessionId);
            attached.pop();
            if (parentFrameId) next.push({ ...info, parentFrameId });
            continue;
          }
          await walk(childSessionId, childTree, parentFrameId);
          attachedAny = true;
        } catch {
          // The frame vanished between enumeration and attach.
        }
      }
      if (!attachedAny) break;
      pending = next;
    }

    // One round trip per frame, in parallel: an iframe-heavy page would otherwise
    // pay the CDP latency serially.
    await Promise.all(
      [...frames.values()].map(async (frame) => {
        frame.ax = await loadTree(
          frame.sessionId,
          frame.standalone ? null : frame.frameId,
        );
      }),
    );

    const ownerToFrame = new Map();
    await Promise.all(
      [...frames.values()]
        .filter((frame) => frame.parentFrameId)
        .map(async (frame) => {
          const parent = frames.get(frame.parentFrameId);
          const sessionId = parent?.sessionId ?? mainSessionId;
          try {
            const { backendNodeId } = await internalCdp.send(
              "DOM.getFrameOwner",
              { frameId: frame.frameId },
              sessionId,
            );
            if (backendNodeId) {
              ownerToFrame.set(`${frame.parentFrameId}:${backendNodeId}`, frame.frameId);
            }
          } catch {
            // A frame without a resolvable owner (or a raced navigation) is skipped.
          }
        }),
    );

    return { mainSessionId, rootFrameId, frames, ownerToFrame, attached };
  } catch (error) {
    await Promise.allSettled(attached.map(sessionId => internalCdp.detach(sessionId)));
    throw error;
  }
}

export function findAxNodeByBackendId(collected, backendNodeId, frameId) {
  if (frameId !== undefined && !collected.frames.has(frameId)) {
    throw subtreeArgumentError("Snapshot subtree root frameId was not found in the page. Pass the frameId reported by a ref from this page, or omit it.");
  }
  let found = null;
  let ambiguous = false;
  for (const frame of collected.frames.values()) {
    if (frameId !== undefined && frame.frameId !== frameId) continue;
    if (!frame.ax) continue;
    for (const node of frame.ax.nodes) {
      if (node.backendDOMNodeId !== backendNodeId) continue;
      const match = { frame, node };
      if (frameId !== undefined || !frame.parentFrameId) return match;
      if (found) ambiguous = true;
      else found = match;
    }
  }
  if (ambiguous) {
    throw subtreeArgumentError("Snapshot subtree root matched multiple nodes with the same backendNodeId. The id is not unique across frames; pass the frameId reported by the ref to select one.");
  }
  return found;
}

function subtreeArgumentError(message) {
  return Object.assign(new Error(message), { error_code: "EGO_INVALID_ARGUMENT" });
}

/** Frames whose viewport can be measured with this session's DOMSnapshot. */
export function filterableFrames(collected) {
  const frames = new Set();
  for (const frame of collected.frames.values()) {
    if (!frame.parentFrameId || frame.standalone) frames.add(frame.frameId);
  }
  return frames;
}

/** Backend node ids inside each session's viewport, for `only_within_viewport`. */
export async function collectViewportVisibility(internalCdp, collected) {
  const bySession = new Map();
  for (const frame of collected.frames.values()) {
    if (bySession.has(frame.sessionId)) continue;
    if (frame.parentFrameId && !frame.standalone) {
      bySession.set(frame.sessionId, null);
      continue;
    }
    bySession.set(
      frame.sessionId,
      await visibleBackendIds(internalCdp, frame.sessionId),
    );
  }
  return bySession;
}

async function visibleBackendIds(internalCdp, sessionId) {
  try {
    const { documents = [] } = await internalCdp.send(
      "DOMSnapshot.captureSnapshot",
      { computedStyles: [], includeDOMRects: true },
      sessionId,
    );
    const visible = new Set();
    for (const document of documents) {
      const { nodes, layout } = document || {};
      if (!nodes?.backendNodeId || !layout?.bounds || !layout?.nodeIndex) {
        continue;
      }
      const { bounds, nodeIndex } = layout;
      // Chromium serializes `bounds` as one [x, y, w, h] per nodeIndex entry.
      const boundsAt = (index) =>
        Array.isArray(bounds[index])
          ? bounds[index]
          : bounds.slice(index * 4, index * 4 + 4);
      // Bounds are in screen pixels, so the viewport has to come from the same
      // snapshot: node 0 is the document and its box is the viewport. Sizes the
      // page reports are CSS pixels, off by the screen scale and browser zoom,
      // and devicePixelRatio cannot convert them: it follows emulated scales,
      // which these bounds ignore.
      const [, , viewWidth, viewHeight] = boundsAt(nodeIndex.indexOf(0));
      const viewX = document.scrollOffsetX ?? 0;
      const viewY = document.scrollOffsetY ?? 0;
      for (let index = 0; index < nodeIndex.length; index += 1) {
        const [x, y, width, height] = boundsAt(index);
        if (!(width > 0 && height > 0)) continue;
        if (
          x < viewX + viewWidth &&
          x + width > viewX &&
          y < viewY + viewHeight &&
          y + height > viewY
        ) {
          const backendNodeId = nodes.backendNodeId[nodeIndex[index]];
          if (backendNodeId) visible.add(backendNodeId);
        }
      }
    }
    return visible;
  } catch {
    return null;
  }
}

export function isFastProbe(maxResultLength) {
  return (
    Number.isFinite(maxResultLength) &&
    maxResultLength > 0 &&
    maxResultLength <= FAST_PROBE_LENGTH
  );
}
