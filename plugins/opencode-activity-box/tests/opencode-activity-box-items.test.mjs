// Activity item extraction and viewer-text helpers: module imports, no
// source extraction (the pure module has no TUI dependencies).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activityEvent,
  activityItems,
  clampText,
  cellWidth,
  clockTime,
  contrastRatio,
  durationMs,
  durationText,
  eventTypeName,
  firstLine,
  formatSections,
  formatValue,
  glyphChar,
  glyphHeat,
  glyphStrip,
  glyphTone,
  heatT,
  heatTile,
  hexColor,
  itemById,
  latestTaskItem,
  messageID,
  messageParts,
  messageRole,
  messageText,
  mixHex,
  neighbor,
  outputText,
  partText,
  partWindows,
  readableTile,
  relativeTime,
  DIGEST_MAX_CHARS,
  requestDigest, requestStateKey,
  rightCell,
  timeStamp,
  toolIcon,
  toolInputSections,
  truncateCells,
  wrapLines,
  sectionLines,
  SECTION_MAX_ROWS,
  STRIP_ROWS,
  stripScrollbar,
  stripRollTarget,
  stripRowJump,
  STRIP_BAR_TRACK,
  STRIP_BAR_THUMB,
  taskTurns,
  timeSpan,
  timingText,
  sidebarTimingText,
  sidebarDetailText,
  wrapSegmentRows,
  diffInfo,
  editRows,
  textDiffLines,
  fileType,
  unifiedPatch,
  markedItems,
  navSequence,
  navTarget,
  cursorTarget,
  requestBase,
  requestBaseIndex,
  requestItem,
  messageModel,
  messageCost,
  requestCostText,
  requestCostAmountText,
  itemCostText,
  itemSummary,
  requestHoverText,
  subagentCostText,
  modelLabel,
} from "../src/activity-items.mjs";

function msg(parts) {
  return { id: "ses_1:msg", parts };
}

test("messageCost preserves recorded zero and rejects missing or invalid costs", () => {
  assert.equal(messageCost({ cost: 0.012 }), 0.012);
  assert.equal(messageCost({ info: { cost: 0 } }), 0);
  for (const cost of [undefined, null, -1, NaN, Infinity, "0.1", {}]) {
    assert.equal(messageCost({ cost }), null);
  }
  assert.equal(messageCost(undefined), null);
});

test("requestCostText labels shared USD cost without rounding tiny charges to zero", () => {
  assert.equal(requestCostText({ req: 1, requestCost: 0.012 }), "request cost 1.2¢");
  assert.equal(requestCostText({ req: 1, requestCost: 0.0003132 }), "request cost 0.03¢");
  assert.equal(requestCostText({ req: 1, requestCost: 0.0001 }), "request cost 0.01¢");
  assert.equal(requestCostText({ req: 1, requestCost: 0.5 }), "request cost 50¢");
  assert.equal(requestCostText({ req: 1, requestCost: 1 }), "request cost $1");
  assert.equal(requestCostText({ req: 1, requestCost: 1.23456 }), "request cost $1.23");
  assert.equal(requestCostText({ req: 1, requestCost: 0 }), "request cost $0");
  assert.equal(requestCostText({ req: 1, requestCost: 0.0000001 }), "request cost <0.01¢");
  assert.equal(requestCostText({ req: 1 }), "request cost unavailable");
  assert.equal(requestCostText({}), "");
});

test("all assistant actions carry one shared cost and request cards never sum it", () => {
  const parts = [
    { type: "reasoning", text: "thinking" },
    { type: "text", text: "answer" },
    { type: "tool", tool: "read", state: { status: "completed", input: {}, output: "ok" } },
  ];
  const items = activityItems([{ id: "a", type: "assistant", cost: 0.012, parts }]);
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((item) => item.requestCost), [0.012, 0.012, 0.012]);
  const card = requestItem(items, 1);
  assert.equal(card.requestCost, 0.012);
  assert.match(card.sections[1].text, /request cost 1\.2¢/);
  assert.doesNotMatch(card.sections[2].text, /request cost|1\.2¢/);
  assert.doesNotMatch(card.sections[2].text, /cost|not itemized|not recorded/);
  assert.equal(requestCostText(card), "request cost 1.2¢");
  const missing = activityItems([{ id: "b", type: "assistant", parts }]);
  assert.equal(requestItem(missing, 1).requestCost, null);
  assert.match(requestItem(missing, 1).sections[1].text, /cost unavailable/);
  const zero = activityItems([{ id: "c", info: { role: "assistant", cost: 0 }, parts }]);
  assert.equal(requestItem(zero, 1).requestCost, 0);
});

test("only request cards display cost; all other actions omit it entirely", () => {
  assert.equal(itemCostText({ kind: "request", req: 1, requestCost: 0.012 }), "request cost 1.2¢");
  for (const kind of ["thought", "output"]) {
    assert.equal(itemCostText({ kind, req: 1, requestCost: 0.012 }), "");
  }
  for (const kind of ["tool", "command"]) {
    assert.equal(itemCostText({ kind, req: 1, requestCost: 0 }), "");
  }
  assert.equal(itemCostText(null), "");
});

test("request marker hover includes the total once, plus request timing", () => {
  const items = [
    { id: "a", req: 1, kind: "thought", requestCost: 0.012, start: 1700000000000, end: 1700000001000 },
    { id: "b", req: 1, kind: "tool", requestCost: 0.012, start: 1700000001000, end: 1700000002000 },
  ];
  const text = requestHoverText(items, 1);
  assert.match(text, /^req 1 · /);
  assert.match(text, /2\.0s/);
  assert.match(text, /request cost 1\.2¢/);
  assert.equal(text.match(/request cost/g).length, 1);
  assert.doesNotMatch(text, /2\.4¢/);
  assert.match(requestHoverText([{ id: "c", req: 2 }], 2), /cost unavailable/);
  assert.equal(requestHoverText([], 3), "req 3");
});

test("reasoning parts become thought items with the @ icon and full text", () => {
  const items = activityItems([msg([{ type: "reasoning", text: "why\nmore" }])]);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "thought");
  assert.equal(items[0].icon, "@");
  assert.equal(items[0].label, "why");
  assert.deepEqual(items[0].sections, [{ label: "thinking", text: "why\nmore" }]);
});

test("empty reasoning parts are skipped (still-empty thinking blocks)", () => {
  assert.deepEqual(activityItems([msg([{ type: "reasoning", text: "   " }])]), []);
  assert.deepEqual(activityItems([msg([{ type: "reasoning" }])]), []);
});

test("bash/shell tools become command items with the > icon", () => {
  const items = activityItems([
    msg([
      {
        type: "tool",
        tool: "bash",
        state: { status: "completed", input: { command: "ls -la\ncwd detail" }, output: "file.txt" },
      },
    ]),
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "command");
  assert.equal(items[0].icon, ">");
  assert.equal(items[0].label, "ls -la");
  assert.equal(items[0].sections[0].label, "command");
  assert.equal(items[0].sections[0].text, "ls -la\ncwd detail");
  assert.equal(items[0].sections.at(-1).label, "output");
  assert.equal(items[0].sections.at(-1).text, "file.txt");
});

test("tool icons follow kind and status", () => {
  assert.equal(toolIcon("bash", "completed"), ">");
  assert.equal(toolIcon("shell", "running"), ">");
  assert.equal(toolIcon("todowrite", "completed"), "*");
  assert.equal(toolIcon("edit", "completed"), "\u0394");
  assert.equal(toolIcon("write", "error"), "\u0394");
  assert.equal(toolIcon("read", "completed"), "r");
  // Error/in-flight icons keep their status first cell and decorate it with
  // the base action glyph, so glyphActionKey() can recover the category
  // (the renderer still draws only the first cell).
  assert.equal(toolIcon("grep", "error"), "Xg");
  assert.equal(toolIcon("read", "error"), "Xr");
  assert.equal(toolIcon("read", "running"), "\u2026r");
  assert.equal(toolIcon("webfetch", "running"), "\u2026f");
  assert.equal(toolIcon("read", "completed"), "r");
  assert.equal(toolIcon("websearch", "completed"), "s");
  assert.equal(toolIcon("glob", "completed"), "o");
  assert.equal(toolIcon("execute", "completed"), "x");
  assert.equal(toolIcon("task", "completed"), "t");
  assert.equal(toolIcon("multiedit", "completed"), "\u0394");
  assert.equal(toolIcon("apply_patch", "completed"), "\u0394");
  assert.equal(toolIcon("compress", "completed"), "c");
  assert.equal(toolIcon("question", "completed"), "?");
  assert.equal(toolIcon("create", "completed"), "\u0394");
  assert.equal(toolIcon("Frobnicate", "completed"), "f");
  assert.equal(toolIcon("", "completed"), "\u00b7");
  assert.equal(glyphTone({ icon: "\u0394" }), "green");
  assert.equal(glyphTone({ icon: "r" }), "green");
  assert.equal(glyphTone({ icon: "?" }), "red");
});

test("non-shell tools carry input/error/output/metadata sections", () => {
  const items = activityItems([
    msg([
      {
        type: "tool",
        tool: "edit",
        state: {
          status: "error",
          title: "src/a.ts",
          input: { filePath: "src/a.ts" },
          error: "boom",
          output: "ignored when error?",
          metadata: { k: 1 },
        },
      },
    ]),
  ]);
  const labels = items[0].sections.map((s) => s.label);
  assert.deepEqual(labels, ["input", "error", "output", "metadata"]);
  assert.equal(items[0].label, "src/a.ts");
  assert.equal(items[0].sections[1].text, "boom");
});

test("empty tool output reports running vs recorded state", () => {
  const [running] = activityItems([
    msg([{ type: "tool", tool: "read", state: { status: "running", input: {} } }]),
  ]);
  assert.equal(running.sections.at(-1).text, "(still running)");
  const [done] = activityItems([msg([{ type: "tool", tool: "read", state: { status: "completed", input: {} } }])]);
  assert.equal(done.sections.at(-1).text, "(none recorded)");
});

test("label falls back to the tool name without a title", () => {
  const [item] = activityItems([
    msg([{ type: "tool", tool: "webfetch", state: { status: "completed", input: { url: "https://x" } } }]),
  ]);
  assert.equal(item.label, "webfetch");
  assert.equal(item.icon, "f");
});

test("itemSummary names the action without repeating its kind", () => {
  assert.equal(itemSummary({ kind: "thought", label: "why", sections: [{ label: "thinking", text: "why\nmore" }] }), "thought: 8 char");
  assert.equal(itemSummary({ kind: "thought", sections: [{ label: "thinking", text: "  abc  " }] }), "thought: 3 char");
  assert.equal(itemSummary({ kind: "output", label: "All done." }), "reply: All done.");
  assert.equal(itemSummary({ kind: "output" }), "reply");
  assert.equal(itemSummary({ kind: "request", req: 33 }), "req 33");
  assert.equal(itemSummary({ kind: "request" }), "request");
  assert.equal(itemSummary({ kind: "command", label: "ls -la" }), "command: ls -la");
  assert.equal(itemSummary({ kind: "tool", tool: "read", detail: "a.mjs" }), "read a.mjs");
  assert.equal(itemSummary({ kind: "tool", tool: "execute" }), "execute");
  assert.equal(itemSummary({ label: "req 33" }), "req 33");
  assert.equal(itemSummary(null), "");
});

test("tool items carry the salient detail the hover summary names", () => {
  const items = activityItems([
    msg([
      {
        type: "tool",
        tool: "read",
        state: { status: "completed", input: { filePath: "/home/u/projects/demo/src/a.mjs" } },
      },
      {
        type: "tool",
        tool: "grep",
        state: { status: "completed", input: { pattern: "hover", path: "src" } },
      },
      {
        type: "tool",
        tool: "edit",
        state: { status: "completed", title: "src/a.ts", input: { filePath: "src/a.ts" } },
      },
      {
        type: "tool",
        tool: "execute",
        state: { status: "completed", input: { code: "await tools.canvas_draw({ x: 0 })\nawait tools.grep({})" } },
      },
      {
        type: "tool",
        tool: "skill",
        state: { status: "completed", input: { id: "paint-canvas" } },
      },
    ]),
  ]);
  assert.equal(itemSummary(items[0]), "read a.mjs");
  assert.equal(itemSummary(items[1]), "grep hover");
  assert.equal(itemSummary(items[2]), "edit a.ts");
  assert.equal(itemSummary(items[3]), "execute canvas_draw");
  assert.equal(itemSummary(items[4]), "skill paint-canvas");
});

test("task and subagent items name the subagent instead of its prompt", () => {
  const items = activityItems([
    msg([
      {
        type: "tool",
        tool: "task",
        state: {
          status: "completed",
          input: {
            description: "Run the full suite",
            prompt: "You are the doer. Implement the change.",
            subagent_type: "doer",
          },
        },
      },
      {
        type: "tool",
        tool: "subagent",
        state: { status: "completed", input: { agent: "reviewer", prompt: "Review the diff" } },
      },
      {
        type: "tool",
        tool: "task",
        state: {
          status: "completed",
          input: { description: "Run the full suite", prompt: "You are the doer. Implement the change." },
        },
      },
    ]),
  ]);
  assert.equal(items[0].detail, "doer");
  assert.equal(itemSummary(items[0]), "doer");
  assert.ok(!itemSummary(items[0]).includes("Run the full suite"));
  assert.ok(!itemSummary(items[0]).includes("You are the doer"));
  assert.equal(itemSummary(items[1]), "reviewer");
  assert.equal(items[2].detail, "");
  assert.equal(itemSummary(items[2]), "task");
  // The full prompt stays in the viewer body even though hover hides it.
  assert.equal(items[0].sections[0].label, "input");
  assert.equal(items[0].sections[0].text, "description: Run the full suite\nsubagent_type: doer");
  assert.equal(items[0].sections[1].label, "prompt");
  assert.equal(items[0].sections[1].text, "You are the doer. Implement the change.");
});

test("task inputs render as fields and keep the prompt's real line breaks", () => {
  const prompt = "**Task**: x\n\n- a\n- b";
  const sections = toolInputSections("task", {
    agent: "reviewer",
    description: "Review the change",
    prompt,
  });
  assert.deepEqual(sections, [
    { label: "input", text: "agent: reviewer\ndescription: Review the change" },
    { label: "prompt", text: prompt },
  ]);
  assert.ok(sections[1].text.includes("\n"));
  assert.ok(!sections[1].text.includes("\\n"));
  const text = formatSections(sections);
  assert.ok(!text.includes('"agent"'));
  assert.ok(!/\\n/.test(text));
});

test("subagent inputs keep short fields as key: value lines and always section the prompt", () => {
  const short = toolInputSections("subagent", {
    agent: "reviewer",
    description: "Review the change",
  });
  assert.deepEqual(short, [
    { label: "input", text: "agent: reviewer\ndescription: Review the change" },
  ]);
  assert.ok(!formatSections(short).includes("{"));

  const withPrompt = toolInputSections("subagent", {
    agent: "reviewer",
    description: "Review the change",
    prompt: "Check it",
  });
  assert.deepEqual(withPrompt, [
    { label: "input", text: "agent: reviewer\ndescription: Review the change" },
    { label: "prompt", text: "Check it" },
  ]);
});

test("other tools keep the JSON input view and empty task inputs fall back to it", () => {
  const input = { pattern: "x", path: "a.mjs" };
  assert.deepEqual(toolInputSections("grep", input), [
    { label: "input", text: formatValue(input) },
  ]);
  assert.deepEqual(toolInputSections("task", {}), [{ label: "input", text: "{}" }]);
});

test("firstLine trims, skips leading blanks, and caps length", () => {
  assert.equal(firstLine("  hi\nthere"), "hi");
  assert.equal(firstLine("\n\n  x"), "x");
  assert.equal(firstLine("a".repeat(70), 10), "a".repeat(9) + "\u2026");
});

test("formatValue pretty-prints objects and passes strings through", () => {
  assert.equal(formatValue("x"), "x");
  assert.equal(formatValue({ a: 1 }), '{\n  "a": 1\n}');
  assert.equal(formatValue(null), "");
});

test("formatSections joins labeled blocks with blank lines", () => {
  const text = formatSections([
    { label: "command", text: "ls" },
    { label: "output", text: "a\nb" },
  ]);
  assert.equal(text, "command:\nls\n\noutput:\na\nb");
});

test("clampText truncates huge payloads with a note", () => {
  const big = "x".repeat(50);
  assert.equal(clampText(big, 10), "xxxxxxxxxx\n[\u2026 truncated 40 characters \u2026]");
  assert.equal(clampText("small", 10), "small");
});

test("cellWidth approximates tabs and wide glyphs", () => {
  assert.equal(cellWidth("abc"), 3);
  assert.equal(cellWidth("\t"), 4);
  assert.equal(cellWidth("\u4e2d"), 2); // CJK wide
});

test("wrapLines keeps short and blank lines intact", () => {
  assert.deepEqual(wrapLines("ab\n\ncd", 10), ["ab", "", "cd"]);
});

test("wrapLines breaks at spaces and drops only the wrap-point space", () => {
  assert.deepEqual(wrapLines("aaa bbb ccc", 7), ["aaa bbb", "ccc"]);
});

test("wrapLines hard-splits runs longer than the width", () => {
  assert.deepEqual(wrapLines("abcdefghij", 4), ["abcd", "efgh", "ij"]);
});

test("wrapLines preserves indentation and exact spacing inside a line", () => {
  assert.deepEqual(wrapLines("    indented  keep", 100), ["    indented  keep"]);
});

test("wrapLines clamps degenerate widths to 1 column", () => {
  assert.deepEqual(wrapLines("ab", 0), ["a", "b"]);
});

test("truncateCells returns text unchanged when it fits", () => {
  assert.equal(truncateCells("abc", 3), "abc");
  assert.equal(truncateCells("", 3), "");
  assert.equal(truncateCells(undefined, 3), "");
});

test("truncateCells cuts at the width and appends an ellipsis", () => {
  assert.equal(truncateCells("abcdef", 4), "abc\u2026");
});

test("truncateCells accounts for wide characters", () => {
  assert.equal(truncateCells("\u65e5\u672c\u8a9e x", 5), "\u65e5\u672c\u2026");
});

test("truncateCells clamps degenerate widths to 1 column", () => {
  assert.equal(truncateCells("ab", 0), "\u2026");
});

test("messageParts normalizes flat v2, wrapper, and content shapes", () => {
  assert.deepEqual(messageParts({ type: "assistant", content: [{ type: "text", text: "x" }] }), [
    { type: "text", text: "x" },
  ]);
  assert.deepEqual(messageParts({ info: { id: "m" }, parts: [{ type: "reasoning", text: "t" }] }), [
    { type: "reasoning", text: "t" },
  ]);
  assert.deepEqual(messageParts({ parts: [{ type: "tool", tool: "bash" }] }), [{ type: "tool", tool: "bash" }]);
  assert.deepEqual(messageParts({ type: "user", text: "hello" }), []);
  assert.deepEqual(messageParts({ content: ["junk", null, { type: "text", text: "ok" }] }), [
    { type: "text", text: "ok" },
  ]);
  assert.deepEqual(messageParts(undefined), []);
});

test("messageID covers flat and wrapper ids", () => {
  assert.equal(messageID({ id: "msg_a" }), "msg_a");
  assert.equal(messageID({ info: { id: "msg_b" } }), "msg_b");
  assert.equal(messageID({}), "msg");
});

test("partText reads text/thinking/reasoning/content string keys", () => {
  assert.equal(partText({ text: "a" }), "a");
  assert.equal(partText({ thinking: "b" }), "b");
  assert.equal(partText({ reasoning: "c" }), "c");
  assert.equal(partText({ content: "d" }), "d");
  assert.equal(partText({ text: 42, content: "e" }), "e");
  assert.equal(partText({}), "");
});

test("flattened assistant messages expose thoughts and tools via content", () => {
  const items = activityItems([
    { id: "msg_u", type: "user", text: "prompt" },
    {
      id: "msg_a",
      type: "assistant",
      content: [
        { type: "reasoning", thinking: "hmm why" },
        { type: "tool", name: "bash", state: { status: "completed", input: { command: "ls" }, output: "ok" } },
      ],
    },
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, "thought");
  assert.equal(items[0].label, "hmm why");
  assert.equal(items[1].kind, "command");
  assert.equal(items[1].label, "ls");
  assert.equal(items[1].icon, ">");
});

test("activityItems stamps each item with its model request number", () => {
  const items = activityItems([
    { id: "m1", type: "assistant", content: [{ type: "reasoning", thinking: "a" }] },
    {
      id: "m2",
      type: "assistant",
      content: [
        { type: "tool", name: "bash", state: { status: "completed", input: { command: "ls" }, output: "ok" } },
        { type: "tool", name: "grep", state: { status: "completed", input: { pattern: "x" }, output: "ok" } },
      ],
    },
  ]);
  // One request per assistant message: the batch shares the number.
  assert.deepEqual(items.map((item) => item.req), [1, 2, 2]);
});

test("requestBaseIndex counts the assistant messages before each identified message", () => {
  const messages = [
    { id: "u0", type: "user", text: "ask" },
    { id: "a1", type: "assistant", content: [{ type: "reasoning", thinking: "one" }] },
    { id: "a2", type: "assistant", content: [{ type: "reasoning", thinking: "two" }] },
    { id: "u3", type: "user", text: "again" },
    { id: "a4", type: "assistant", content: [{ type: "reasoning", thinking: "three" }] },
  ];
  assert.deepEqual(requestBaseIndex(messages), {
    ids: ["u0", "a1", "a2", "u3", "a4"],
    before: [0, 0, 1, 2, 2],
  });
  // requestBase reads the same counts back by id.
  assert.deepEqual(messages.map((m) => requestBase(requestBaseIndex(messages), m.id)), [0, 0, 1, 2, 2]);
  assert.equal(requestBase(requestBaseIndex(messages), "unknown"), 0);
  assert.equal(requestBase(null, "u0"), 0);
  assert.deepEqual(requestBaseIndex(undefined), { ids: [], before: [] });
  assert.deepEqual(requestBaseIndex([]), { ids: [], before: [] });
});

test("activityItems starts request numbers at the reqBase offset", () => {
  const window = [
    { id: "w1", type: "assistant", content: [{ type: "reasoning", thinking: "a" }] },
    { id: "w2", type: "assistant", content: [{ type: "reasoning", thinking: "b" }] },
  ];
  assert.deepEqual(activityItems(window, { reqBase: 2 }).map((item) => item.req), [3, 4]);
  // One-argument calls keep numbering from the start of the list.
  assert.deepEqual(activityItems(window).map((item) => item.req), [1, 2]);
  // A non-finite base falls back to the default.
  assert.deepEqual(activityItems(window, { reqBase: Number.NaN }).map((item) => item.req), [1, 2]);
});

test("a windowed message list numbers requests from the session start", () => {
  // Synthetic page split: three assistant messages precede the window, whose
  // first id is the fourth message, so its requests are numbered 4 and 5.
  const messages = [
    { id: "a1", type: "assistant", content: [{ type: "reasoning", thinking: "one" }] },
    { id: "a2", type: "assistant", content: [{ type: "reasoning", thinking: "two" }] },
    { id: "a3", type: "assistant", content: [{ type: "reasoning", thinking: "three" }] },
    { id: "u4", type: "user", text: "next ask" },
    { id: "a5", type: "assistant", content: [{ type: "reasoning", thinking: "four" }] },
    { id: "a6", type: "assistant", content: [{ type: "reasoning", thinking: "five" }] },
  ];
  const window = messages.slice(3);
  const base = requestBase(requestBaseIndex(messages), window[0].id);
  assert.equal(base, 3);
  assert.deepEqual(activityItems(window, { reqBase: base }).map((item) => item.req), [4, 5]);
});

test("markedItems marks each model request's first action with an entry", () => {
  const items = [{ id: "a", req: 1 }, { id: "b", req: 1 }, { id: "c", req: 2 }, { id: "d" }];
  assert.deepEqual(markedItems(items), [
    { mark: true, req: 1, id: "a" },
    items[0],
    items[1],
    { mark: true, req: 2, id: "c" },
    items[2],
    items[3], // no request stamp — passes unmarked
  ]);
  assert.deepEqual(markedItems([{ id: "z" }]), [{ id: "z" }]);
  assert.deepEqual(markedItems([]), []);
});

test("glyphStrip lays a : request marker before every request's batch", () => {
  const items = [
    { id: "a", icon: ">", turn: 1, req: 1 },
    { id: "b", icon: "r", turn: 1, req: 1 },
    { id: "c", icon: ">", turn: 1, req: 2 },
  ];
  const s = glyphStrip(items, "a", 10);
  assert.deepEqual(s.rows[0].map((cell) => cell.glyph), [":", ">", "r", ":", ">"]);
  assert.deepEqual(s.rows[0].map((cell) => cell.tone), ["orange", "green", "green", "orange", "green"]);
  assert.equal(s.rows[0][0].req, 1);
  assert.equal(s.rows[0][0].id, "a");
  assert.equal(s.rows[0][3].req, 2);
  assert.equal(s.rows[0][3].id, "c");
});

test("glyphStrip lights the : marker up when its request card is the current stop", () => {
  const items = [
    { id: "a", icon: ">", turn: 1, req: 1 },
    { id: "b", icon: "r", turn: 1, req: 1 },
    { id: "c", icon: ">", turn: 1, req: 2 },
  ];
  const onCard = glyphStrip(items, "req:2", 10);
  assert.deepEqual(onCard.rows[0].map((cell) => cell.current), [false, false, false, true, false]);
  const onFirst = glyphStrip(items, "req:1", 10);
  assert.deepEqual(onFirst.rows[0].map((cell) => cell.current), [true, false, false, false, false]);
  const onAction = glyphStrip(items, "a", 10);
  assert.deepEqual(onAction.rows[0].map((cell) => cell.current), [false, true, false, false, false]);
});

test("activityItems stamps the turn's full prompt on its items", () => {
  const items = activityItems([
    { id: "u1", type: "user", content: [{ type: "text", text: "fix the bug\nplease" }] },
    {
      id: "m1",
      type: "assistant",
      content: [{ type: "tool", name: "bash", state: { status: "completed", input: { command: "ls" }, output: "ok" } }],
    },
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].prompt, "fix the bug");
  assert.equal(items[0].promptText, "fix the bug\nplease");
});

test("requestItem builds the request card for one model request's batch", () => {
  const items = [
    { id: "a", req: 1, kind: "command", icon: ">", label: "ls", status: "completed", turn: 3, prompt: "fix the bug", promptText: "fix the bug\nplease", start: 1000, end: 2500, estimated: false },
    { id: "b", req: 1, kind: "tool", icon: "r", label: "read x", status: "completed", turn: 3, prompt: "fix the bug", promptText: "fix the bug\nplease", start: 2600, end: 3000, estimated: true },
    { id: "c", req: 2, kind: "tool", icon: "*", label: "plan", status: "running", turn: 3, prompt: "fix the bug", promptText: "fix the bug\nplease", start: 4000, end: null, estimated: true },
  ];
  const card = requestItem(items, 1);
  assert.equal(card.id, "req:1");
  assert.equal(card.kind, "request");
  assert.equal(card.anchor, "a");
  assert.equal(card.status, "completed");
  assert.equal(card.start, 1000);
  assert.equal(card.end, 3000);
  assert.equal(card.estimated, true);
  assert.equal(card.sections[0].label, "prompt");
  assert.equal(card.sections[0].text, "fix the bug\nplease");
  assert.match(card.sections[1].text, /req 1 \u00b7 turn 3 \u00b7 2 actions/);
  assert.match(card.sections[1].text, /1 command, 1 tool/);
  assert.match(card.sections[1].text, /2\.0s/);
  assert.equal(card.sections[2].text.split("\n").length, 2);
  assert.match(card.sections[2].text, /> ls/);
  // A still-running batch reports running instead of a total duration.
  const running = requestItem(items, 2);
  assert.equal(running.status, "running");
  assert.match(running.sections[1].text, /running/);
  assert.equal(requestItem(items, 99), null);
  assert.equal(requestItem([], 1), null);
  // The card id is exactly the beautify-store key its gist state lives under
  // (requestGist writes requestStateKey(req); the viewer's beautified() reads
  // it back) — pin the expressions together so they cannot drift apart again
  // and silently hide the gist.
  assert.equal(card.id, requestStateKey(1));
  assert.equal(requestStateKey(1), "req:1");
  assert.equal(requestStateKey(undefined), "req:");
});

test("navSequence puts each request's card where its : marker sits", () => {
  const items = [{ id: "a", req: 1 }, { id: "b", req: 1 }, { id: "c", req: 2 }];
  assert.deepEqual(navSequence(items).map((entry) => entry.id), ["req:1", "a", "b", "req:2", "c"]);
  assert.deepEqual(navSequence([]), []);
});

test("navTarget steps through request cards as well as actions", () => {
  const items = [{ id: "a", req: 1 }, { id: "b", req: 1 }, { id: "c", req: 2 }];
  const card = requestItem(items, 2);
  // On a card: right/down steps into the request's first action; left/up out
  // to the action before the request.
  assert.equal(navTarget(items, card, 1), items[2]);
  assert.equal(navTarget(items, card, -1), items[1]);
  // From an action, one stop along the stream lands on the `:` marker's
  // card just before the request's first action.
  assert.equal(navTarget(items, items[0], -1)?.id, "req:1");
  assert.equal(navTarget(items, items[1], 1)?.id, "req:2");
  assert.equal(navTarget(items, items[2], -1)?.id, "req:2");
  assert.equal(navTarget(items, items[0], 1), items[1]);
  // Either end is null: the stream's first stop is the first request's card.
  assert.equal(navTarget([{ id: "a", req: 1 }], requestItem([{ id: "a", req: 1 }], 1), -1), null);
  assert.equal(navTarget(items, items[2], 1), null);
  assert.equal(navTarget(items, undefined, 1), null);
});

test("cursorTarget steps from the pending mark, not the shown stop", () => {
  const items = [{ id: "a", req: 1 }, { id: "b", req: 1 }, { id: "c", req: 2 }];
  const shown = items[0];
  // No walk pending: a step leaves the shown stop (`a` → `b`).
  assert.equal(cursorTarget(items, null, shown, 1), items[1]);
  // A held key chains every repeat off the mark: with the mark already on
  // `b`, the next step lands on `c`'s `:` card (`req:2`) — and the one
  // after that inside the request (`c`) — several stops past the shown `a`.
  const mark = cursorTarget(items, null, shown, 1);
  assert.equal(cursorTarget(items, mark, shown, 1)?.id, "req:2");
  assert.equal(cursorTarget(items, { id: "req:2" }, shown, 1), items[2]);
  // Walking back chains off the mark the same way (`b` → `a`).
  assert.equal(cursorTarget(items, items[1], shown, -1), items[0]);
  // Either end and a null anchor stay null.
  assert.equal(cursorTarget(items, items[2], shown, 1), null);
  assert.equal(cursorTarget(items, null, null, 1), null);
});

test("messageRole reads flat type/role and wrapper role", () => {
  assert.equal(messageRole({ type: "user" }), "user");
  assert.equal(messageRole({ role: "assistant" }), "assistant");
  assert.equal(messageRole({ info: { role: "user" } }), "user");
  assert.equal(messageRole({}), "");
  assert.equal(messageRole(undefined), "");
});

test("messageModel reads model from flat and wrapped shapes", () => {
  // Flat v2 shape: message.model = {id, providerID, variant}
  const m1 = messageModel({ type: "assistant", model: { id: "m1", providerID: "prov", variant: "default" } });
  assert.equal(m1.id, "m1");
  assert.equal(m1.providerID, "prov");
  assert.equal(m1.variant, "default");

  // Wrapped shape: message.info.modelID + message.info.providerID
  const m2 = messageModel({ info: { modelID: "m2", providerID: "prov2" } });
  assert.equal(m2.id, "m2");
  assert.equal(m2.providerID, "prov2");

  // No model
  assert.equal(messageModel({ type: "user" }), null);
  assert.equal(messageModel(undefined), null);
});

test("modelLabel formats provider/id or fallback", () => {
  assert.equal(modelLabel({ providerID: "anthropic", id: "claude-sonnet" }), "anthropic/claude-sonnet");
  assert.equal(modelLabel({ providerID: "", id: "solo" }), "solo");
  assert.equal(modelLabel({ providerID: "onlyprov", id: "" }), "onlyprov");
  assert.equal(modelLabel(null), "");
  assert.equal(modelLabel(""), "");
});

test("requestItem meta line includes model when present", () => {
  const items = [
    { id: "a", req: 1, kind: "command", icon: ">", label: "ls", status: "completed", turn: 1, prompt: "hi", promptText: "hi", start: 1000, end: 2000, estimated: false, model: "anthropic/claude-sonnet" },
    { id: "b", req: 1, kind: "tool", icon: "r", label: "read", status: "completed", turn: 1, prompt: "hi", promptText: "hi", start: 2100, end: 3000, estimated: false, model: "anthropic/claude-sonnet" },
  ];
  const card = requestItem(items, 1);
  assert.match(card.sections[1].text, /req 1 · anthropic\/claude-sonnet · turn 1/);
  // Without model, no extra segment
  const items2 = [
    { id: "a", req: 1, kind: "command", icon: ">", label: "ls", status: "completed", turn: 1, prompt: "hi", promptText: "hi", start: 1000, end: 2000, estimated: false },
  ];
  const card2 = requestItem(items2, 1);
  assert.match(card2.sections[1].text, /req 1 · turn 1/);
  assert.doesNotMatch(card2.sections[1].text, /anthropic/);
});

test("messageText prefers part texts, then top-level text", () => {
  assert.equal(messageText({ type: "user", text: "hello" }), "hello");
  assert.equal(
    messageText({ content: [{ type: "text", text: "a" }, { type: "reasoning", text: "b" }] }),
    "a\nb",
  );
  assert.equal(messageText({ info: { text: "wrapped" } }), "wrapped");
  assert.equal(messageText({ content: ["junk"] }), "");
  assert.equal(messageText(undefined), "");
});

test("timeStamp normalizes epoch seconds, epoch ms, and ISO strings", () => {
  assert.equal(timeStamp(1700000000), 1700000000000);
  assert.equal(timeStamp(1700000000000), 1700000000000);
  assert.equal(timeStamp("2023-11-14T22:13:20.000Z"), 1700000000000);
  assert.equal(timeStamp(null), null);
  assert.equal(timeStamp("not a date"), null);
});

test("relativeTime renders compact ages", () => {
  const now = 1700000000000;
  assert.equal(relativeTime(now - 30000, now), "30s");
  assert.equal(relativeTime(now - 150000, now), "3m");
  assert.equal(relativeTime(now - 2 * 3600000, now), "2h");
  assert.equal(relativeTime(now - 3 * 86400000, now), "3d");
  assert.equal(relativeTime(null, now), "");
});

test("clockTime renders the local wall-clock time, dating other days", () => {
  // Local-time constructors keep the expectation timezone-independent.
  const at = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, s).getTime();
  const today = at(2026, 11, 5, 14, 2, 35);
  assert.equal(clockTime(at(2026, 11, 5, 9, 0, 26), today), "09:00:26");
  assert.equal(clockTime(at(2026, 11, 1, 9, 0, 26), today), "2026-11-01 09:00:26");
  assert.equal(clockTime(at(2025, 12, 31, 23, 59, 59), today), "2025-12-31 23:59:59");
  // Epoch seconds normalize, and the same instant is its own "today".
  const ms = 1700000000000;
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  assert.equal(clockTime(1700000000, ms), clock);
  assert.equal(clockTime(ms, ms), clock);
  assert.equal(clockTime(null), "");
});

test("durationText renders compact spans", () => {
  assert.equal(durationText(320), "320ms");
  assert.equal(durationText(4200), "4.2s");
  assert.equal(durationText(42000), "42s");
  assert.equal(durationText(185000), "3m 05s");
  assert.equal(durationText(2 * 3600000 + 11 * 60000), "2h 11m");
  assert.equal(durationText(-5), "0ms");
});

test("timingText shows start, end, and how long the action took", () => {
  const at = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, s).getTime();
  const now = at(2026, 11, 5, 14, 0, 0);
  const start = at(2026, 11, 1, 9, 0, 26);
  const end = start + 4200;
  // An older action dates its start; the same-day end stays time-only.
  assert.equal(timingText({ start, end }, now), "2026-11-01 09:00:26 \u2192 09:00:30 (4.2s)");
  // Reconstructed windows carry a `≈` on the duration.
  assert.equal(timingText({ start, end, estimated: true }, now), "2026-11-01 09:00:26 \u2192 09:00:30 (\u2248 4.2s)");
  // In flight: the end is still open, the elapsed time runs "so far".
  // Its 30s reference moment is the same local day, so no date appears.
  assert.equal(
    timingText({ start }, start + 30000),
    "09:00:26 \u2192 \u2026 (30s so far)",
  );
  // A still-running action started on an older day keeps its date.
  assert.match(timingText({ start }, now), /^2026-11-01 09:00:26 \u2192 \u2026 \(\d+h \d+m so far\)$/);
  // Only one end recorded: show just that one.
  assert.equal(timingText({ end }, now), "\u2026 \u2192 2026-11-01 09:00:30");
  assert.equal(timingText({}, now), "");
  // Today's action keeps bare clock times.
  const fresh = at(2026, 11, 5, 9, 0, 26);
  assert.equal(timingText({ start: fresh, end: fresh + 4200 }, now), "09:00:26 \u2192 09:00:30 (4.2s)");
  // A span that crosses midnight dates both sides.
  const late = at(2026, 11, 4, 23, 59, 59);
  assert.equal(
    timingText({ start: late, end: late + 2000 }, now),
    "2026-11-04 23:59:59 \u2192 2026-11-05 00:00:01 (2.0s)",
  );
});

test("sidebarTimingText shows completion time and duration only", () => {
  const at = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, s).getTime();
  const now = at(2026, 11, 5, 14, 0, 0);
  const start = at(2026, 11, 1, 9, 0, 26);
  const end = start + 4200;
  // Completed: end time + duration, no start time; older days carry the date.
  assert.equal(sidebarTimingText({ start, end }, now), "2026-11-01 09:00:30 (4.2s)");
  // Estimated (reconstructed window)
  assert.equal(sidebarTimingText({ start, end, estimated: true }, now), "2026-11-01 09:00:30 (\u2248 4.2s)");
  // In-flight: no completion time, show elapsed so far
  assert.equal(
    sidebarTimingText({ start }, start + 30000),
    `\u2026 (30s so far)`,
  );
  // Only end: just the time, no duration
  assert.equal(sidebarTimingText({ end }, now), "2026-11-01 09:00:30");
  // No timing
  assert.equal(sidebarTimingText({}, now), "");
  // Today's action keeps a bare clock time.
  const fresh = at(2026, 11, 5, 9, 0, 26);
  assert.equal(sidebarTimingText({ start: fresh, end: fresh + 4200 }, now), "09:00:30 (4.2s)");
});

test("sidebarDetailText orders cost, duration, end time and date like the task summary", () => {
  const at = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, s).getTime();
  const now = at(2026, 11, 5, 14, 0, 0);
  const start = at(2026, 11, 1, 9, 0, 26);
  const end = start + 4200;
  const card = { kind: "request", req: 1, requestCost: 0.012, start, end };
  assert.equal(
    sidebarDetailText(card, now),
    "1.2¢ · 4.2s · 09:00:30 2026-11-01",
  );
  // A missing part leaves just the other; both missing gives no row at all.
  assert.equal(sidebarDetailText({ start, end }, now), "4.2s · 09:00:30 2026-11-01");
  assert.equal(sidebarDetailText({ start, end, estimated: true }, now), "≈4.2s · 09:00:30 2026-11-01");
  assert.equal(sidebarDetailText({ end }, now), "09:00:30 2026-11-01");
  const noTiming = { kind: "request", req: 1, requestCost: 0.012 };
  assert.equal(sidebarDetailText(noTiming, now), "1.2¢");
  assert.equal(sidebarDetailText({}, now), "");
  // An unknown charge stays readable without the "request cost" label.
  assert.equal(
    sidebarDetailText({ kind: "request", req: 1, start, end }, now),
    "? · 4.2s · 09:00:30 2026-11-01",
  );
  // In-flight marker: elapsed so far shares its row with the cost.
  assert.equal(
    sidebarDetailText({ kind: "request", req: 1, requestCost: 0.012, start }, start + 30000),
    `1.2¢ · 30s* · …`,
  );
});

test("requestCostAmountText is the bare charge, request cards only", () => {
  assert.equal(requestCostAmountText({ kind: "request", req: 1, requestCost: 0.012 }), "1.2¢");
  assert.equal(requestCostAmountText({ kind: "request", req: 1, requestCost: 0.0003132 }), "0.03¢");
  assert.equal(requestCostAmountText({ kind: "request", req: 1, requestCost: 0.0000001 }), "<0.01¢");
  assert.equal(requestCostAmountText({ kind: "request", req: 1, requestCost: 0.5 }), "50¢");
  assert.equal(requestCostAmountText({ kind: "request", req: 1, requestCost: 1 }), "$1");
  assert.equal(requestCostAmountText({ kind: "request", req: 1, requestCost: 0 }), "$0");
  assert.equal(requestCostAmountText({ kind: "request", req: 1 }), "cost unavailable");
  for (const kind of ["thought", "output", "tool", "command"]) {
    assert.equal(requestCostAmountText({ kind, req: 1, requestCost: 0.012 }), "");
  }
  assert.equal(requestCostAmountText(null), "");
});

test("items carry their timing window", () => {
  const items = activityItems([
    {
      id: "a1",
      type: "assistant",
      time: { start: 1700000000, end: 1700000010 },
      content: [
        {
          type: "tool",
          name: "bash",
          time: { start: 1700000001, end: 1700000005 },
          state: { status: "completed", input: { command: "make" } },
        },
        {
          // still running: start only, no end
          type: "tool",
          name: "bash",
          time: { start: 1700000006 },
          state: { status: "running", input: { command: "sleep" } },
        },
        {
          // no part-level stamps at all: takes its content share of the
          // message window (3 of 18+19+3 generated chars) instead of
          // swallowing the whole thing
          type: "reasoning",
          text: "hmm",
        },
      ],
    },
  ]);
  assert.equal(items.length, 3);
  // Tool calls merge their argument-decode share with their measured run.
  assert.equal(items[0].start, 1700000000000);
  assert.equal(items[0].end, 1700000005000);
  assert.equal(items[1].start, 1700000004500);
  assert.equal(items[1].end, null);
  assert.equal(items[2].start, 1700000009250);
  assert.equal(items[2].end, 1700000010000);
  // Reconstructed windows carry a `≈` on the duration.
  assert.equal(items[2].estimated, true);
  // The age stamp is the window start.
  assert.equal(items[0].time, 1700000000000);
});

test("partWindows splits the model phase by generated size", () => {
  // The thought/output inversion fix: a 30s turn that generated 3000 chars
  // of thinking and 1000 chars of reply. Neither part carries usable
  // stamps (reply text is never stamped on the wire), so the model phase
  // [created -> streamed] splits 3:1 by generated size instead of the reply
  // inheriting the whole window while the thought shows as instant.
  const windows = partWindows(
    {
      id: "m1",
      type: "assistant",
      time: { created: 1700000000000, streamed: 1700000030000, completed: 1700000031000 },
      content: [
        { type: "reasoning", text: "x".repeat(3000) },
        { type: "text", text: "y".repeat(1000) },
      ],
    },
    [
      { type: "reasoning", text: "x".repeat(3000) },
      { type: "text", text: "y".repeat(1000) },
    ],
  );
  assert.deepEqual(windows, [
    { start: 1700000000000, end: 1700000022500, estimated: true },
    { start: 1700000022500, end: 1700000030000, estimated: true },
  ]);
});

test("partWindows keeps real thinking windows and rebuilds the rest around them", () => {
  // 2000 chars over a 20s stamp is a real streaming window (0.1 chars/ms):
  // it is kept verbatim, and the unstamped reply takes what is left of the
  // model phase after it.
  const windows = partWindows(
    {
      id: "m2",
      type: "assistant",
      time: { created: 1700000000000, streamed: 1700000030000, completed: 1700000031000 },
      content: [
        { type: "reasoning", text: "x".repeat(2000), time: { created: 1700000005000, completed: 1700000025000 } },
        { type: "text", text: "y".repeat(1000) },
      ],
    },
    [
      { type: "reasoning", text: "x".repeat(2000), time: { created: 1700000005000, completed: 1700000025000 } },
      { type: "text", text: "y".repeat(1000) },
    ],
  );
  assert.deepEqual(windows, [
    { start: 1700000005000, end: 1700000025000, estimated: false },
    { start: 1700000025000, end: 1700000030000, estimated: true },
  ]);
});

test("partWindows rejects end-of-stream commit stamps", () => {
  // 3000 chars "decoded" in 500ms = 6 chars/ms — above the ~2 chars/ms
  // decode ceiling, so the stamp is an end-of-stream commit stamp and gets
  // rebuilt like an unstamped part (this is what made long thoughts show
  // as instant).
  const windows = partWindows(
    {
      id: "m3",
      type: "assistant",
      time: { created: 1700000000000, streamed: 1700000030000, completed: 1700000031000 },
      content: [
        { type: "reasoning", text: "x".repeat(3000), time: { created: 1700000029500, completed: 1700000030000 } },
      ],
    },
    [{ type: "reasoning", text: "x".repeat(3000), time: { created: 1700000029500, completed: 1700000030000 } }],
  );
  assert.deepEqual(windows, [{ start: 1700000000000, end: 1700000030000, estimated: true }]);
});

test("partWindows rejects blink stamps even at a plausible rate", () => {
  // 89 chars over 50ms is a plausible decode rate — but 50ms is the
  // persistence blink real commit stamps record (30-420ms in session data),
  // not a generation window. Trusting it would leave no room to decode the
  // 2007-char reply that follows it in stream order and squeeze that reply
  // into the tail (the original inversion in miniature).
  const stamp = { created: 1700000029950, completed: 1700000030000 };
  const parts = [
    { type: "reasoning", text: "x".repeat(89), time: stamp },
    { type: "text", text: "y".repeat(2007) },
  ];
  const windows = partWindows(
    {
      id: "m3b",
      type: "assistant",
      time: { created: 1700000000000, streamed: 1700000030000, completed: 1700000031000 },
      content: parts,
    },
    parts,
  );
  // Both parts rebuild from their content share: the reply gets nearly all
  // of it (2007 of 2096 chars), the thought a sliver.
  assert.equal(windows[0].estimated, true);
  assert.equal(windows[1].estimated, true);
  assert.ok(windows[1].end - windows[1].start > 25000, `reply got ${windows[1].end - windows[1].start}ms`);
  assert.ok(windows[0].end - windows[0].start < 5000, `thought got ${windows[0].end - windows[0].start}ms`);
});

test("partWindows merges tool argument decode with the measured run", () => {
  // Two generated parts of equal size split the 20s model phase 50/50; the
  // tool item then extends to its measured execution end, so the time its
  // arguments took to generate is no longer attributed to nobody.
  const windows = partWindows(
    {
      id: "m4",
      type: "assistant",
      time: { created: 1700000000000, streamed: 1700000020000, completed: 1700000025000 },
      content: [
        { type: "reasoning", text: "ab" },
        {
          type: "tool",
          name: "bash",
          time: { created: 1700000019900, ran: 1700000020000, completed: 1700000024000 },
          state: { status: "completed", input: {} },
        },
      ],
    },
    [
      { type: "reasoning", text: "ab" },
      {
        type: "tool",
        name: "bash",
        time: { created: 1700000019900, ran: 1700000020000, completed: 1700000024000 },
        state: { status: "completed", input: {} },
      },
    ],
  );
  assert.deepEqual(windows, [
    { start: 1700000000000, end: 1700000010000, estimated: true },
    { start: 1700000010000, end: 1700000024000, estimated: true },
  ]);
});

test("partWindows has nothing to say without a message window", () => {
  assert.deepEqual(partWindows({ id: "m5", parts: [] }, [{ type: "reasoning", text: "hmm" }]), [null]);
  assert.deepEqual(partWindows(undefined, []), []);
});

test("a long thought no longer shows as instant next to a short reply", () => {
  const items = activityItems([
    {
      id: "m6",
      type: "assistant",
      time: { created: 1700000000000, streamed: 1700000030000, completed: 1700000031000 },
      content: [
        {
          // commit stamp: 9000 chars claimed in 50ms
          type: "reasoning",
          text: "x".repeat(9000),
          time: { created: 1700000029950, completed: 1700000030000 },
        },
        { type: "text", text: "done" },
      ],
    },
  ]);
  assert.ok(durationMs(items[0]) > 25000, `thought showed ${durationMs(items[0])}ms`);
  assert.ok(durationMs(items[1]) < 5000, `reply showed ${durationMs(items[1])}ms`);
  assert.match(timingText(items[0]), /\u2248/);
});

test("timeSpan reads the live {created, ran, completed} wire shape", () => {
  // Tool call: created -> ran -> completed (ran is the action start).
  const tool = timeSpan({ created: 1700000000, ran: 1700000001, completed: 1700000005 });
  assert.deepEqual(tool, { start: 1700000001000, end: 1700000005000 });
  // Thought: created -> completed only.
  assert.deepEqual(timeSpan({ created: 1700000000, completed: 1700000002 }), {
    start: 1700000000000,
    end: 1700000002000,
  });
  // Message: created -> streamed -> completed.
  assert.deepEqual(timeSpan({ created: 1700000000, streamed: 1700000001, completed: 1700000003 }), {
    start: 1700000000000,
    end: 1700000003000,
  });
  // In flight: completed absent, end stays open.
  assert.deepEqual(timeSpan({ created: 1700000000 }), { start: 1700000000000, end: null });
  // The most precise key wins across records: state.time.start (here
  // 1700000001) beats the outer created (1700000000).
  assert.deepEqual(timeSpan({ created: 1700000000 }, { start: 1700000001, end: 1700000002 }), {
    start: 1700000001000,
    end: 1700000002000,
  });
  // No record at all: nothing measured.
  assert.deepEqual(timeSpan(undefined, null), { start: null, end: null });
});

test("items carry their timing window on the live wire shape", () => {
  const items = activityItems([
    {
      id: "b1",
      type: "assistant",
      time: { created: 1700000000, streamed: 1700000002, completed: 1700000010 },
      content: [
        {
          type: "tool",
          name: "execute",
          time: { created: 1700000001, ran: 1700000002, completed: 1700000005 },
          state: { status: "completed", input: {} },
        },
        {
          // still running: created/ran but no completed
          type: "tool",
          name: "execute",
          time: { created: 1700000006, ran: 1700000006 },
          state: { status: "running", input: {} },
        },
        {
          // text parts carry no time at all: inherits the message's window
          type: "text",
          text: "done",
        },
      ],
    },
  ]);
  assert.equal(items.length, 3);
  // Tool calls merge their argument-decode share with their measured run.
  assert.equal(items[0].start, 1700000000000);
  assert.equal(items[0].end, 1700000005000);
  assert.equal(items[1].start, 1700000000500);
  assert.equal(items[1].end, null);
  // Text parts carry no stamps at all: their content share of the model
  // phase (4 of 2+2+4 generated chars) replaces the old whole-message
  // fallback.
  assert.equal(items[2].start, 1700000001000);
  assert.equal(items[2].end, 1700000002000);
  assert.equal(items[2].estimated, true);
  assert.equal(items[0].time, 1700000000000);
  // Timing text is non-empty on real data (this is what the hover row and
  // the viewer top row render).
  assert.notEqual(timingText(items[0]), "");
  assert.notEqual(timingText(items[2]), "");
});

test("items carry their turn number, task prompt, and timestamp", () => {
  const items = activityItems([
    { id: "u1", type: "user", text: "fix the tests" },
    {
      id: "a1",
      type: "assistant",
      content: [
        {
          type: "tool",
          name: "bash",
          time: { start: 1700000000000 },
          state: { status: "completed", input: { command: "make" } },
        },
      ],
    },
    { id: "u2", type: "user", text: "now the docs\nsecond line" },
    { id: "a2", type: "assistant", content: [{ type: "reasoning", text: "hmm" }] },
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].turn, 1);
  assert.equal(items[0].prompt, "fix the tests");
  assert.equal(items[0].time, 1700000000000);
  assert.equal(items[1].turn, 2);
  assert.equal(items[1].prompt, "now the docs");
});

test("sectionLines tags label and body rows and separates sections", () => {
  const lines = sectionLines([
    { label: "thinking", text: "alpha beta" },
    { label: "output", text: "done" },
  ], 5);
  assert.deepEqual(lines, [
    { text: "thinking:", role: "label", label: "thinking" },
    { text: "alpha", role: "body", label: "thinking" },
    { text: "beta", role: "body", label: "thinking" },
    { text: "", role: "body", label: "output" },
    { text: "\u2500\u2500\u2500\u2500\u2500", role: "rule", label: "output" },
    { text: "output:", role: "label", label: "output" },
    { text: "done", role: "body", label: "output" },
  ]);
});

test("neighbor walks the chronological list and stops at the edges", () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.equal(neighbor(items, "b", -1), items[0]);
  assert.equal(neighbor(items, "b", 1), items[2]);
  assert.equal(neighbor(items, "a", -1), null);
  assert.equal(neighbor(items, "c", 1), null);
  assert.equal(neighbor(items, "zz", 1), null);
  assert.equal(neighbor(undefined, "a", 1), null);
});

test("itemById returns the fresh copy and null for unknown ids", () => {
  const items = [{ id: "a", status: "running" }, { id: "b" }];
  assert.equal(itemById(items, "a"), items[0]);
  assert.equal(itemById(items, "zz"), null);
  assert.equal(itemById(undefined, "a"), null);
  // A rebuilt items list (every refresh) resolves to the newer object.
  const refreshed = [{ id: "a", status: "completed" }, { id: "b" }];
  assert.equal(itemById(refreshed, "a"), refreshed[0]);
  assert.equal(itemById(refreshed, "a").status, "completed");
});

test("sectionLines keeps blank bodies and ignores junk sections", () => {
  const lines = sectionLines([{ label: "output", text: "" }, null, "x"], 10);
  assert.deepEqual(lines, [
    { text: "output:", role: "label", label: "output" },
    { text: "", role: "body", label: "output" },
  ]);
});

test("sectionLines separates results from inputs with a rule row", () => {
  const lines = sectionLines(
    [
      { label: "command", text: "echo" },
      { label: "error", text: "bad" },
      { label: "output", text: "ok" },
    ],
    4,
  );
  const rules = lines.filter((line) => line.role === "rule");
  assert.deepEqual(rules, [
    { text: "\u2500\u2500\u2500\u2500", role: "rule", label: "error" },
    { text: "\u2500\u2500\u2500\u2500", role: "rule", label: "output" },
  ]);
  // each rule sits right before its section's label row
  assert.equal(lines[lines.indexOf(rules[0]) + 1].text, "error:");
  assert.equal(lines[lines.indexOf(rules[1]) + 1].text, "output:");
});

test("command sections become syntax-colored code rows", () => {
  const lines = sectionLines([{ label: "command", text: "echo 'x'" }], 20);
  assert.deepEqual(lines, [
    { text: "command:", role: "label", label: "command" },
    {
      text: "echo 'x'",
      role: "code",
      label: "command",
      segments: [
        { text: "echo", cls: "command" },
        { text: " ", cls: "plain" },
        { text: "'x'", cls: "string" },
      ],
    },
  ]);
});

test("wrapSegmentRows wraps across segments keeping classes", () => {
  const rows = wrapSegmentRows([[{ text: "aaa ", cls: "x" }, { text: "bbb", cls: "y" }]], 5);
  assert.deepEqual(rows, [
    [{ text: "aaa", cls: "x" }],
    [{ text: "bbb", cls: "y" }],
  ]);
});

test("wrapSegmentRows coalesces classes and clamps width to 1", () => {
  assert.deepEqual(wrapSegmentRows([[{ text: "a", cls: "x" }, { text: "b", cls: "x" }]], 10), [
    [{ text: "ab", cls: "x" }],
  ]);
  assert.deepEqual(wrapSegmentRows([[{ text: "\u65e5\u65e5", cls: "x" }]], 1), [
    [{ text: "\u65e5", cls: "x" }],
    [{ text: "\u65e5", cls: "x" }],
  ]);
});

test("glyphChar collapses icons to one cell", () => {
  // Any multi-cell icon that slips in still collapses to its first cell.
  assert.equal(glyphChar("ab"), "a");
  assert.equal(glyphChar("\u0394"), "\u0394");
  assert.equal(glyphChar("@"), "@");
  assert.equal(glyphChar(" \u2713"), "\u2713");
});

test("glyphChar falls back for empty icons", () => {
  assert.equal(glyphChar(""), "\u00b7");
  assert.equal(glyphChar(undefined), "\u00b7");
  assert.equal(glyphChar("ab"), "a");
});

test("activityItems records assistant text as output items", () => {
  const items = activityItems([
    { type: "user", text: "do it" },
    {
      type: "assistant",
      content: [{ type: "text", text: "All done.\nSecond line" }],
    },
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "output");
  assert.equal(items[0].icon, "\u00bb");
  assert.equal(items[0].label, "All done.");
  assert.deepEqual(items[0].sections, [{ label: "output", text: "All done.\nSecond line" }]);
  assert.equal(items[0].turn, 1);
  assert.equal(items[0].prompt, "do it");
});

test("activityItems skips user, synthetic, and blank text parts", () => {
  const items = activityItems([
    { type: "assistant", content: [{ type: "text", text: "keep" }] },
    { type: "user", text: "a prompt", parts: [{ type: "text", text: "user words" }] },
    {
      type: "assistant",
      content: [
        { type: "text", text: "synthetic", synthetic: true },
        { type: "text", text: "   " },
      ],
    },
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0].label, "keep");
});

test("textDiffLines produces unified-style lines with stats", () => {
  const r = textDiffLines("a\nb\nc", "a\nB\nc");
  assert.deepEqual(r.lines, [" a", "-b", "+B", " c"]);
  assert.equal(r.additions, 1);
  assert.equal(r.deletions, 1);
});

test("textDiffLines treats empty text as no lines", () => {
  assert.deepEqual(textDiffLines("", "x\ny").lines, ["+x", "+y"]);
  assert.deepEqual(textDiffLines("x", "").lines, ["-x"]);
  assert.deepEqual(textDiffLines("", "").lines, []);
});

test("diffInfo rebuilds an edit diff from oldString/newString", () => {
  const info = diffInfo({
    type: "tool",
    tool: "edit",
    state: { status: "completed", input: { filePath: "src/a.ts", oldString: "x", newString: "y" } },
  });
  assert.equal(info.available, true);
  assert.equal(info.path, "src/a.ts");
  assert.deepEqual(info.lines, ["-x", "+y"]);
  assert.equal(info.additions, 1);
  assert.equal(info.deletions, 1);
});

test("diffInfo handles write as pure additions with a note", () => {
  const info = diffInfo({
    type: "tool",
    tool: "write",
    state: { input: { filePath: "f.md", content: "hi" } },
  });
  assert.equal(info.available, true);
  assert.deepEqual(info.lines, ["+hi"]);
  assert.match(info.note, /previous file/);
});

test("diffInfo splits multiedit entries into hunks", () => {
  const info = diffInfo({
    type: "tool",
    tool: "multiedit",
    state: {
      input: {
        filePath: "f",
        edits: [
          { oldString: "a", newString: "b" },
          { oldString: "c", newString: "d" },
        ],
      },
    },
  });
  assert.equal(info.available, true);
  assert.deepEqual(info.lines, ["@@ edit 1", "-a", "+b", "@@ edit 2", "-c", "+d"]);
  assert.equal(info.additions, 2);
  assert.equal(info.deletions, 2);
});

test("diffInfo returns null for non-edit tools and marks missing data", () => {
  assert.equal(diffInfo({ type: "tool", tool: "bash", state: { input: { command: "ls" } } }), null);
  const info = diffInfo({ type: "tool", tool: "edit", state: { input: { filePath: "f" } } });
  assert.equal(info.available, false);
  assert.deepEqual(info.lines, []);
});

test("editRows renders the native edit block with a line-number gutter", () => {
  const info = diffInfo({
    type: "tool",
    tool: "edit",
    state: {
      input: { filePath: "src/a.ts" },
      metadata: {
        filediff: {
          file: "src/a.ts",
          patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n one\n-two\n+Two\n three\n",
        },
      },
    },
  });
  const rows = editRows(info, 40);
  assert.equal(rows[0].role, "edit-head");
  assert.equal(rows[0].text, "\u2190 Edit src/a.ts");
  // File headers and the first hunk header are never shown.
  assert.deepEqual(rows.slice(1).map((r) => r.role), ["diff-context", "diff-del", "diff-add", "diff-context"]);
  assert.deepEqual(rows.slice(1).map((r) => r.text), ["1  one", "2 -two", "2 +Two", "3  three"]);
  assert.deepEqual(rows[2].segments, [
    { text: "2", cls: "lineno" },
    { text: " -", cls: "sign-del" },
    { text: "two", cls: "plain" },
  ]);
  assert.equal(rows[2].bg, "del");
  assert.equal(rows[3].bg, "add");
});

test("editRows shows @@ separators between hunks only", () => {
  const rows = editRows(
    { path: "f", lines: ["@@ -1,1 +1,1 @@", "-a", "+b", "@@ -10,1 +10,1 @@", "-c", "+d"], available: true },
    40,
  );
  assert.deepEqual(
    rows.map((r) => r.role),
    ["edit-head", "diff-del", "diff-add", "diff-hunk", "diff-del", "diff-add"],
  );
  assert.equal(rows[3].text, " @@ -10,1 +10,1 @@");
  assert.equal(rows[3].bg, "context");
});

test("editRows keeps synthetic @@ edit N markers and skips file headers", () => {
  const rows = editRows(
    {
      path: "f",
      lines: ["@@ edit 1", "-a", "+b", "@@ edit 2", "--- x", "+++ y", "\\ No newline", "-c", "+d"],
      available: true,
    },
    40,
  );
  assert.deepEqual(
    rows.map((r) => r.role),
    ["edit-head", "diff-hunk", "diff-del", "diff-add", "diff-hunk", "diff-del", "diff-add"],
  );
  assert.deepEqual(
    rows.slice(1).map((r) => r.text),
    [" @@ edit 1", " -a", " +b", " @@ edit 2", " -c", " +d"],
  );
  assert.deepEqual(rows[2].segments, [
    { text: " -", cls: "sign-del" },
    { text: "a", cls: "plain" },
  ]);
});

test("editRows clips long rows and keeps the gutter aligned", () => {
  const rows = editRows({ path: "f", lines: ["-aaaa", "+bb"], available: true }, 5);
  assert.deepEqual(
    rows.slice(1).map((r) => r.text),
    [" -aa\u2026", " +bb"],
  );
});

test("editRows surfaces notes and the empty fallback", () => {
  const noted = editRows({ path: "f", lines: [], available: true, note: "no previous content" }, 40);
  assert.deepEqual(
    noted.map((r) => r.role),
    ["edit-head", "diff-note", "diff-note"],
  );
  assert.equal(noted[1].text, "note: no previous content");
  assert.equal(noted[2].text, "(no diff data recorded for this edit)");
});

test("diffInfo reads the native metadata.files FileDiff.Info record", () => {
  const info = diffInfo({
    type: "tool",
    tool: "edit",
    state: {
      input: { path: "src/a.ts", oldString: "x", newString: "y" },
      metadata: {
        files: [{ file: "src/a.ts", patch: "@@ -1 +1 @@\n-x\n+y", additions: 1, deletions: 1, status: "modified" }],
      },
    },
  });
  assert.equal(info.path, "src/a.ts");
  assert.deepEqual(info.lines, ["@@ -1 +1 @@", "-x", "+y"]);
  assert.equal(info.additions, 1);
  assert.equal(info.deletions, 1);
  assert.equal(info.available, true);
});

test("glyphTone maps glyphs to color tones", () => {
  assert.equal(glyphTone({ icon: "@" }), "green");
  assert.equal(glyphTone({ icon: ">" }), "green");
  assert.equal(glyphTone({ icon: "\u00bb" }), "base");
  assert.equal(glyphTone({ icon: "\u0394" }), "green");
  assert.equal(glyphTone({ icon: "*" }), "green");
  assert.equal(glyphTone({ icon: "\u2713" }), "green");
  assert.equal(glyphTone({ icon: "X" }), "red");
  assert.equal(glyphTone({ icon: "\u2026" }), "yellow");
  assert.equal(glyphTone(undefined), "green");
});

test("durationMs reads the item's timing window", () => {
  // Timestamps run through timeStamp() (epoch seconds normalize to ms), so
  // the fixtures use realistic epoch-ms values.
  assert.equal(durationMs({ start: 1792461886798, end: 1792461888298 }), 1500);
  assert.equal(durationMs({ start: 1792461886798, end: null }), null);
  assert.equal(durationMs({ start: null, end: 1792461888298 }), null);
  assert.equal(durationMs({}), null);
  assert.equal(durationMs({ start: 1792461888298, end: 1792461886798 }), 0); // clamped, never negative
});

test("heatT spreads durations over 0..1 on a log scale", () => {
  assert.equal(heatT(10, 10, 100), 0);
  assert.equal(heatT(100, 10, 100), 1);
  assert.ok(Math.abs(heatT(Math.sqrt(1000), 10, 100) - 0.5) < 1e-9); // log midpoint
  assert.equal(heatT(5, 10, 100), 0); // below the window clamps
  assert.equal(heatT(500, 10, 100), 1); // above the window clamps
  assert.equal(heatT(0, 0, 5000), 0); // sub-millisecond reads as 1ms at the floor
  assert.equal(heatT(0, 0, 0), 1); // degenerate window: the plain bright end
  assert.equal(heatT(42, 42, 42), 1);
});

test("mixHex blends hex colors at the given position", () => {
  assert.equal(mixHex("#000000", "#ffffff", 0), "#000000");
  assert.equal(mixHex("#000000", "#ffffff", 1), "#ffffff");
  assert.equal(mixHex("#000000", "#ffffff", 0.5), "#808080");
  assert.equal(mixHex("#ff0000", "#0000ff", 0.5), "#800080");
  assert.equal(mixHex("#f00", "#00f", 0.5), "#800080"); // shorthand #rgb
  assert.equal(mixHex("#000000", "#ffffff", 2), "#ffffff"); // t clamps to 0..1
  assert.equal(mixHex("junk", "#ffffff", 0.5), "#ffffff");
  assert.equal(mixHex("#ffffff", "junk", 0.5), "#ffffff");
  assert.equal(mixHex("junk", "junk", 0.5), "");
});

test("hexColor normalizes host colors to #rrggbb", () => {
  assert.equal(hexColor("#abc"), "#aabbcc"); // shorthand expands
  assert.equal(hexColor("#AABBCC"), "#aabbcc");
  assert.equal(hexColor("#aabbccdd"), "#aabbcc"); // alpha drops
  assert.equal(hexColor("rgb(1, 2, 3)"), "#010203");
  assert.equal(hexColor("rgba(255, 0, 128, 0.5)"), "#ff0080");
  assert.equal(hexColor("rgb(100%, 0%, 50%)"), "#ff0080");
  assert.equal(hexColor({ r: 255, g: 0, b: 128 }), "#ff0080"); // 0..255 channels
  assert.equal(hexColor({ r: 1, g: 0, b: 0.5 }), "#ff0080"); // 0..1 channels
  assert.equal(hexColor({ toInts: () => [1, 2, 3, 255] }), "#010203"); // the RGBA class
  assert.equal(hexColor({ r: 1, g: 2, b: 3, intent: "default" }), ""); // sentinel: not paint
  assert.equal(hexColor("junk"), "");
  assert.equal(hexColor(null), "");
  assert.equal(hexColor(undefined), "");
});

test("mixHex accepts RGBA-like theme colors", () => {
  // The theme hands colors over as RGBA objects; the color math must
  // treat them exactly like their hex spellings.
  assert.equal(mixHex("#000000", { r: 255, g: 255, b: 255 }, 0.5), "#808080");
  assert.equal(mixHex({ r: 255, g: 0, b: 0 }, "#0000ff", 0.5), "#800080");
  assert.equal(mixHex({ intent: "default" }, "#ffffff", 0.5), "#ffffff"); // sentinel passes through
});

test("heatTile and readableTile accept RGBA theme colors", () => {
  const objectGreen = { r: 95, g: 255, b: 135 };
  assert.equal(heatTile(objectGreen, 0), heatTile("#5fff87", 0));
  assert.notEqual(heatTile(objectGreen, 1), "#000000"); // the tile glows, not black
  assert.equal(
    readableTile(objectGreen, { r: 255, g: 95, b: 95 }, 0.5),
    readableTile("#5fff87", "#ff5f5f", 0.5),
  );
  // A sentinel is not paint: an unjudgeable ink keeps the plain ramp.
  assert.equal(
    readableTile({ r: 0, g: 0, b: 0, intent: "default" }, "#ff5f5f", 1),
    heatTile("#ff5f5f", 1),
  );
});

test("heatTile glows out of the panel up to the full alert red", () => {
  const base = "#5fff87";
  assert.equal(heatTile(base, 0), mixHex("#000000", base, 0.1)); // a faint tint
  assert.equal(heatTile(base, 1), mixHex("#000000", base, 1)); // the hot end: the base itself
  assert.equal(heatTile(base, -5), heatTile(base, 0)); // t clamps to 0..1
  assert.equal(heatTile(base, 5), heatTile(base, 1));
  // Standard relative luminance: the tile must rise strictly with t up to
  // the base itself — the slowest tile IS the theme's alert red. The UI
  // paints readableTile on top of this ramp instead, capping it to the ink.
  const lum = (hex) => {
    const chan = (i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * chan(1) + 0.7152 * chan(3) + 0.0722 * chan(5);
  };
  let prev = -1;
  for (let i = 0; i <= 10; i += 1) {
    const value = lum(heatTile(base, i / 10));
    assert.ok(value > prev, `t=${i / 10} does not glow brighter`);
    prev = value;
  }
  assert.ok(prev <= lum(base), `hot end ${heatTile(base, 1)} outgrows its base`);
});

test("contrastRatio is the WCAG text-contrast ratio", () => {
  assert.ok(Math.abs(contrastRatio("#ffffff", "#000000") - 21) < 1e-9);
  assert.ok(Math.abs(contrastRatio("#000000", "#ffffff") - 21) < 1e-9); // symmetric
  assert.equal(contrastRatio("#5fff87", "#5fff87"), 1); // a color on itself
  assert.ok(contrastRatio("#5fff87", "#141e18") > 4.5); // green on the dark panel reads
  assert.equal(contrastRatio("junk", "#000000"), 0); // unparseable: no claim
  assert.equal(contrastRatio("#ffffff", undefined), 0);
});

test("readableTile dims the ramp instead of flipping the glyph ink", () => {
  // The ink is the caller's semantic hue and never changes; the tile tops
  // out below whatever that hue survives, so it clears 4.5:1 everywhere on
  // the ramp while still glowing strictly upward with t.
  const lum = (hex) => {
    const chan = (i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * chan(1) + 0.7152 * chan(3) + 0.0722 * chan(5);
  };
  for (const hue of ["#5fff87", "#5fd7ff", "#ffff5f", "#ff5f5f", "#ffffff"]) {
    let prev = -1;
    for (let i = 0; i <= 10; i += 1) {
      const tile = readableTile(hue, "#ff5f5f", i / 10);
      assert.ok(/^#[0-9a-f]{6}$/.test(tile), tile);
      assert.ok(contrastRatio(hue, tile) >= 4.5, `${hue} on ${tile} (t=${i / 10})`);
      assert.ok(lum(tile) > prev, `hue=${hue} t=${i / 10} does not glow brighter`);
      prev = lum(tile);
    }
  }
  // A bright ink caps the hot end below the full alert red — the ramp
  // still spans its faint tint (t=0) up to exactly that cap (t=1).
  const capped = readableTile("#5fff87", "#ff5f5f", 1);
  assert.notEqual(capped, heatTile("#ff5f5f", 1));
  assert.equal(readableTile("#5fff87", "#ff5f5f", 0), mixHex("#000000", capped, 0.1));
  // An unjudgeable ink — or one too dark to read even on black — keeps the
  // plain ramp: a consistent ink beats a rescued one.
  assert.equal(readableTile("junk", "#ff5f5f", 1), heatTile("#ff5f5f", 1));
  assert.equal(readableTile(undefined, "#ff5f5f", 1), heatTile("#ff5f5f", 1));
  assert.equal(readableTile("#200000", "#ff5f5f", 1), heatTile("#ff5f5f", 1));
});

test("every heat tile keeps its glyph readable (WCAG contrast)", () => {
  // The ramp over several theme reds and several inks: whatever the theme
  // hands us, the semantic hue drawn on each tile clears 4.5:1 — the tile
  // yields, the glyph never changes color.
  for (const base of ["#ff5f5f", "#cc2222", "#888888", "#b6c4cf"]) {
    for (const ink of ["#5fff87", "#5fd7ff", "#ffff5f", "#ffffff"]) {
      for (let i = 0; i <= 10; i += 1) {
        const tile = readableTile(ink, base, i / 10);
        assert.ok(contrastRatio(tile, ink) >= 4.5, `base=${base} ink=${ink} t=${i / 10}: ${ink} on ${tile}`);
      }
    }
  }
});

test("taskTurns numbers user messages and keeps prompts", () => {
  const turns = taskTurns([
    { type: "user", text: "first task\nmore" },
    { type: "assistant", content: [{ type: "text", text: "hi" }] },
    { type: "user", text: "  " },
  ]);
  assert.equal(turns.length, 2);
  assert.deepEqual(turns[0], { turn: 1, prompt: "first task", time: null, hasText: true });
  assert.equal(turns[1].turn, 2);
  assert.equal(turns[1].prompt, "(no prompt)");
  // hasText mirrors the host's ya() candidate filter: only prompts with
  // non-empty text are stops for user-message navigation.
  assert.equal(turns[1].hasText, false);
});

test("taskTurns stays in lockstep with activityItems turn tagging", () => {
  const messages = [
    { type: "user", text: "do it" },
    {
      type: "assistant",
      content: [{ type: "tool", name: "bash", state: { status: "completed", input: { command: "ls" }, output: "ok" } }],
    },
    { type: "user", text: "nothing here" },
  ];
  const turns = taskTurns(messages);
  const items = activityItems(messages);
  assert.equal(turns.length, 2);
  assert.equal(items.length, 1);
  assert.equal(items[0].turn, 1);
  assert.equal(items[0].prompt, turns[0].prompt);
  assert.equal(turns[1].prompt, "nothing here");
});

test("taskTurns handles empty and junk input", () => {
  assert.deepEqual(taskTurns(undefined), []);
  assert.deepEqual(taskTurns([]), []);
  assert.deepEqual(taskTurns(["junk", 5, null]), []);
});

test("fileType maps extensions like the host highlighter", () => {
  assert.equal(fileType("src/a.ts"), "typescript");
  assert.equal(fileType("src/a.tsx"), "typescript");
  assert.equal(fileType("script.js"), "typescript");
  assert.equal(fileType("main.py"), "python");
  assert.equal(fileType("README.md"), "markdown");
  assert.equal(fileType("build.zig"), "zig");
  assert.equal(fileType("mystery.xyz"), "none");
  assert.equal(fileType(""), "none");
  assert.equal(fileType(undefined), "none");
});

test("unifiedPatch builds real @@ headers with running numbers", () => {
  assert.equal(
    unifiedPatch("a.ts", ["-x", "+y"]),
    "--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-x\n+y",
  );
  const multi = unifiedPatch("f", ["@@ edit 1", "-a", "+b", "@@ edit 2", "-c", "+d"]);
  assert.ok(multi.includes("@@ -1,1 +1,1 @@\n-a\n+b"));
  assert.ok(multi.includes("@@ -2,1 +2,1 @@\n-c\n+d"));
  assert.equal(unifiedPatch("f", []), "--- a/f\n+++ b/f");
});

test("diffInfo carries a widget-ready patch", () => {
  const raw = "@@ -1,1 +1,1 @@\n-x\n+y";
  const fromPatch = diffInfo({
    type: "tool",
    tool: "edit",
    state: { input: { path: "a.ts" }, metadata: { files: [{ file: "a.ts", patch: raw, additions: 1, deletions: 1 }] } },
  });
  assert.equal(fromPatch.patch, raw);
  const write = diffInfo({
    type: "tool",
    tool: "write",
    state: { input: { path: "new.txt", content: "one\ntwo" } },
  });
  assert.ok(write.patch.startsWith("--- a/new.txt\n+++ b/new.txt\n@@ "));
  assert.ok(write.patch.includes("\n+one\n+two"));
  const bare = diffInfo({ type: "tool", tool: "edit", state: { input: { path: "a.ts" } } });
  assert.equal(bare.patch, "");
});

test("outputText unwraps terminal-style payloads", () => {
  assert.equal(outputText("raw\nlines"), "raw\nlines");
  assert.equal(outputText({ type: "text", text: "a\nb" }), "a\nb");
  assert.equal(outputText([{ type: "text", text: "one" }, { text: "two" }, "three"]), "one\ntwo\nthree");
  assert.equal(outputText({ stdout: "out", stderr: "err" }), "out\nerr");
  assert.equal(outputText({ message: "boom" }), "boom");
  assert.equal(outputText(null), "");
  assert.ok(outputText({ type: "image", url: "x" }).includes('"url"'));
});

test("sectionLines keeps ANSI terminal colors in output bodies", () => {
  const rows = sectionLines([{ label: "output", text: "\u001b[31mfail\u001b[0m ok" }], 20);
  assert.equal(rows[0].role, "label");
  assert.equal(rows[1].role, "code");
  assert.deepEqual(rows[1].segments, [
    { text: "fail", cls: "ansi-red" },
    { text: " ok", cls: "plain" },
  ]);
});

test("sectionLines rules off metadata from the sections above", () => {
  const rows = sectionLines(
    [
      { label: "input", text: "args" },
      { label: "output", text: "ok" },
      { label: "metadata", text: "m: 1" },
    ],
    10,
  );
  const rules = rows.filter((row) => row.role === "rule").map((row) => row.label);
  assert.deepEqual(rules, ["output", "metadata"]);
});

test("eventTypeName reads every data event envelope", () => {
  // plain "data" family
  assert.equal(eventTypeName({ type: "message.updated", data: {} }), "message.updated");
  // data.listen wrapper around the plain family
  assert.equal(eventTypeName({ details: { type: "part.updated", data: {} } }), "part.updated");
  // sync layer: {type:"sync", syncEvent:{type:"part.updated.1", data:{...}}}
  assert.equal(eventTypeName({ type: "sync", syncEvent: { type: "part.updated.1" } }), "part.updated.1");
  assert.equal(eventTypeName({ details: { type: "sync", syncEvent: { type: "message.updated.1" } } }), "message.updated.1");
  // doubly-nested sync envelope
  assert.equal(eventTypeName({ data: { syncEvent: { type: "session.updated.1" } } }), "session.updated.1");
  // unknown shapes
  assert.equal(eventTypeName({ type: "server.connected" }), "server.connected");
  assert.equal(eventTypeName({ details: {} }), "");
  assert.equal(eventTypeName(undefined), "");
});

test("activityEvent matches the message/part/session families only", () => {
  for (const type of ["message.updated", "message.part.updated", "part.updated", "session.deleted"]) {
    assert.equal(activityEvent({ details: { type } }), true, type);
    assert.equal(activityEvent({ type: "sync", syncEvent: { type: `${type}.1` } }), true, type);
  }
  for (const type of ["server.connected", "permission.asked", "sync", ""]) {
    assert.equal(activityEvent({ details: { type } }), false, type);
  }
  assert.equal(activityEvent({ details: { type: "sync", syncEvent: { type: "permission.asked.1" } } }), false);
  assert.equal(activityEvent(undefined), false);
});

test("rightCell right-aligns meta text in a fixed-width cell", () => {
  assert.equal(rightCell("ok", 6), "    ok");
  assert.equal(rightCell("", 3), "   ");
  assert.equal(rightCell(undefined, 2), "  ");
  assert.equal(rightCell("exactly7", 8), "exactly7");
  // never overflows the column, even with wide glyphs
  assert.ok(cellWidth(rightCell("\u0394\u0394\u0394\u0394", 3)) <= 3);
  assert.equal(cellWidth(rightCell("hello", 10)), 10);
});

// --- huge payloads (MBs of base64 image data and friends) -----------------
// These pin linearity: each took many seconds with the old re-measure-the-
// tail loops, which is exactly the full-screen viewer freeze being fixed.

test("wrapLines wraps multi-megabyte single lines in linear time", () => {
  const big = "x".repeat(2_000_000); // base64-style: one enormous unbroken line
  const started = Date.now();
  const rows = wrapLines(big, 80);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `wrapping took ${elapsed}ms (must stay linear)`);
  assert.equal(rows.length, 25_000);
  assert.equal(rows[0], "x".repeat(80));
  assert.equal(rows[rows.length - 1], "x".repeat(80));
  assert.equal(rows.join(""), big); // no characters lost
});

test("wrapSegmentRows wraps huge single rows in linear time", () => {
  const big = "y".repeat(500_000);
  const started = Date.now();
  const rows = wrapSegmentRows([[{ text: big, cls: "plain" }]], 80);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, `wrapping took ${elapsed}ms (must stay linear)`);
  assert.equal(rows.length, 6_250);
  assert.deepEqual(rows[0], [{ text: "y".repeat(80), cls: "plain" }]);
  assert.equal(
    rows.map((segs) => segs.map((seg) => seg.text).join("")).join(""),
    big,
  );
});

test("truncateCells early-exits on megabyte one-liners", () => {
  const started = Date.now();
  assert.equal(truncateCells("x".repeat(1_000_000), 20), "x".repeat(19) + "\u2026");
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2000, `truncateCells took ${elapsed}ms (must early-exit)`);
});

test("firstLine scans lazily over huge text", () => {
  assert.equal(firstLine("x".repeat(1_000_000), 10), "x".repeat(9) + "\u2026");
  assert.equal(firstLine("\n\n\ny", 5), "y");
});

test("sectionLines caps enormous bodies at SECTION_MAX_ROWS rows with a note", () => {
  const text = "x\n".repeat(SECTION_MAX_ROWS + 10); // one row per line + trailing blank
  const lines = sectionLines([{ label: "output", text }], 10);
  assert.equal(lines.filter((line) => line.role === "body").length, SECTION_MAX_ROWS);
  const note = lines[lines.length - 1];
  assert.equal(note.role, "diff-note");
  assert.match(note.text, /truncated \d+ of \d+ rows/);
});

test("editRows caps enormous diffs at SECTION_MAX_ROWS rows with a note", () => {
  const diffLines = Array.from({ length: SECTION_MAX_ROWS + 100 }, (_, i) => `+line ${i}`);
  const rows = editRows({ path: "a.txt", lines: diffLines, available: true }, 40);
  const note = rows[rows.length - 1];
  assert.equal(note.role, "diff-note");
  assert.match(note.text, /truncated \d+ of \d+ rows/);
  assert.ok(rows.length <= SECTION_MAX_ROWS + 3);
});

test("latestTaskItem returns the newest item of the newest task", () => {
  const items = [
    { id: "a", turn: 1 },
    { id: "b", turn: 2 },
    { id: "c", turn: 2 },
    { id: "d", turn: 3 },
    { id: "e", turn: 3 },
  ];
  // Last item in execution order (oldest-first) within the latest turn.
  assert.equal(latestTaskItem(items)?.id, "e");
  // Out-of-order input: still the LAST item of the MAX turn in list order.
  assert.equal(latestTaskItem([items[4], items[0], items[3], items[1]])?.id, "d");
  // A newest task that recorded nothing falls back to the newest item of
  // the newest turn present.
  assert.equal(latestTaskItem([items[0], items[1], items[2]])?.id, "c");
  // Single item; items without a turn count as turn 0.
  assert.equal(latestTaskItem([{ id: "only" }])?.id, "only");
  assert.equal(latestTaskItem([]), undefined);
  assert.equal(latestTaskItem(undefined), undefined);
});

const stripRows = (n) =>
  Array.from({ length: n }, (_, i) => ({ id: `i${i}`, icon: ">", turn: 1 }));

test("glyphStrip shows every sidebar glyph when the row fits", () => {
  const items = [
    { id: "a", icon: ">", turn: 1 },
    { id: "b", icon: "\u0394", turn: 1 },
    { id: "c", icon: "\u2026", turn: 2 },
    { id: "d", icon: "?", turn: 2 },
  ];
  const s = glyphStrip(items, "b", 10);
  assert.equal(s.rows.length, 1);
  // A ` | ` separator (three 1-cell cells) sits where the prompt
  // switches (turn 1 -> 2).
  assert.deepEqual(s.rows[0].map((c) => c.glyph), [">", "\u0394", " ", "|", " ", "\u2026", "?"]);
  assert.deepEqual(s.rows[0].map((c) => c.tone), [
    "green",
    "green",
    "muted",
    "muted",
    "muted",
    "yellow",
    "red",
  ]);
  assert.equal(s.rows[0].filter((c) => c.current).length, 1);
  assert.equal(s.rows[0][1].current, true);
  assert.equal(s.cutLeft, false);
  assert.equal(s.cutRight, false);
});

test("glyphStrip wraps an overflowing run over the rows below", () => {
  const s = glyphStrip(stripRows(7), "i0", 3, 3);
  assert.deepEqual(s.rows.map((row) => row.map((c) => c.id)), [
    ["i0", "i1", "i2"],
    ["i3", "i4", "i5"],
    ["i6"],
  ]);
  assert.equal(s.cutLeft, false);
  assert.equal(s.cutRight, false);
});

test("requestDigest digests each action with what came out of it", () => {
  const batch = [
    {
      id: "m:0",
      kind: "command",
      icon: ">",
      label: "ls -la",
      status: "completed",
      sections: [
        { label: "command", text: "ls -la" },
        { label: "output", text: "total 12\nfoo.txt" },
      ],
      turn: 1,
      req: 1,
      start: 1000,
      end: 2500,
      estimated: false,
      diff: null,
    },
    {
      id: "m:1",
      kind: "tool",
      icon: "\u0394",
      label: "edit file",
      status: "completed",
      sections: [
        { label: "input", text: "patch foo.txt" },
        { label: "error", text: "hunk failed" },
      ],
      turn: 1,
      req: 1,
      start: 2600,
      end: 3000,
      estimated: true,
      diff: { path: "foo.txt", additions: 12, deletions: 3, available: true },
    },
  ]
  const digest = requestDigest(batch)
  assert.match(digest, /> ls -la \u00b7 completed \u00b7 /)
  assert.match(digest, /command: ls -la/)
  assert.match(digest, /output: total 12\nfoo\.txt/)
  assert.match(digest, /\u0394 edit file \u00b7 completed \u00b7 \u2248 /)
  assert.match(digest, /input: patch foo\.txt/)
  assert.match(digest, /error: hunk failed/)
  assert.match(digest, /diff: foo\.txt \+12 -3/)
  assert.equal(requestDigest([]), "")
})

test("requestDigest excerpts long outputs and clamps the digest", () => {
  const batch = Array.from({ length: 50 }, (_, i) => ({
    id: `m:${i}`,
    kind: "command",
    icon: ">",
    label: `cmd ${i}`,
    status: "completed",
    sections: [{ label: "output", text: String(i).repeat(5000) }],
    turn: 1,
    req: 1,
  }))
  const digest = requestDigest(batch)
  assert.match(digest, /\[\u2026 \d+ more chars\]/)
  assert.match(digest, /\[\u2026 \d+ more actions not shown \u2026\]/)
  assert.ok(digest.length <= DIGEST_MAX_CHARS)
})

test("glyphStrip windows around the current glyph and elides both ends", () => {
  const s = glyphStrip(stripRows(9), "i4", 5);
  assert.deepEqual(s.rows[0].map((c) => c.id ?? "\u2026"), ["\u2026", "i3", "i4", "i5", "\u2026"]);
  assert.equal(s.rows[0][0].marker, true);
  assert.equal(s.rows[0][4].marker, true);
  assert.equal(s.rows[0][2].current, true);
  assert.equal(s.cutLeft, true);
  assert.equal(s.cutRight, true);
});

test("glyphStrip reports the window's bounds along the whole run", () => {
  // Windowed: the row shows i3..i5 of the 9-cell run — the `\u2026` corners
  // are markers, not run cells — so start/end are the run's half-open
  // bounds and total is the run's length (what the position bar needs).
  const s = glyphStrip(stripRows(9), "i4", 5);
  assert.equal(s.start, 3);
  assert.equal(s.end, 6);
  assert.equal(s.total, 9);
  // Everything fits: the window is the whole run.
  const fit = glyphStrip(stripRows(4), "i0", 10);
  assert.equal(fit.start, 0);
  assert.equal(fit.end, 4);
  assert.equal(fit.total, 4);
  // Empty run: zero-length bounds.
  const empty = glyphStrip([], "i0", 10);
  assert.deepEqual([empty.start, empty.end, empty.total], [0, 0, 0]);
});

test("stripScrollbar thumbs the visible window's place along the whole run", () => {
  const track = STRIP_BAR_TRACK;
  const thumb = STRIP_BAR_THUMB;
  // A third of the run visible on a 9-cell bar: a 3-cell thumb at the
  // run's start, middle and end — the bar is exactly `width` cells.
  assert.equal(stripScrollbar(0, 3, 9, 9), thumb.repeat(3) + track.repeat(6));
  assert.equal(stripScrollbar(3, 3, 9, 9), track.repeat(3) + thumb.repeat(3) + track.repeat(3));
  assert.equal(stripScrollbar(6, 3, 9, 9), track.repeat(6) + thumb.repeat(3));
  // The thumb never thins below one cell.
  assert.equal(stripScrollbar(0, 0, 100, 10), thumb + track.repeat(9));
  // Everything visible: the thumb fills the bar.
  assert.equal(stripScrollbar(0, 9, 9, 5), thumb.repeat(5));
  // Degenerate input: no width draws nothing, an empty run draws track.
  assert.equal(stripScrollbar(0, 0, 0, 0), "");
  assert.equal(stripScrollbar(0, 0, 0, 4), track.repeat(4));
});

test("stripRollTarget maps a bar position to the item owning that run cell", () => {
  // Nine same-turn items: the run is exactly the nine cells.
  const s9 = stripRows(9);
  assert.deepEqual(stripRollTarget(s9, 0), { id: "i0", req: null });
  assert.deepEqual(stripRollTarget(s9, 4), { id: "i4", req: null });
  assert.deepEqual(stripRollTarget(s9, 8), { id: "i8", req: null });
  // Out of range clamps into the run.
  assert.deepEqual(stripRollTarget(s9, 999), { id: "i8", req: null });
  assert.deepEqual(stripRollTarget(s9, -5), { id: "i0", req: null });
  // A turn switch puts a three-cell separator between: separator cells
  // snap to the nearest item (right first).
  const two = [{ id: "a", icon: ">", turn: 1 }, { id: "b", icon: ">", turn: 2 }];
  assert.deepEqual(stripRollTarget(two, 0), { id: "a", req: null });
  assert.deepEqual(stripRollTarget(two, 1), { id: "b", req: null });
  assert.deepEqual(stripRollTarget(two, 2), { id: "b", req: null });
  assert.deepEqual(stripRollTarget(two, 3), { id: "b", req: null });
  assert.deepEqual(stripRollTarget(two, 99), { id: "b", req: null });
  // A request marker cell carries req: the click opens the request card.
  const reqd = [{ id: "a", icon: ">", turn: 1, req: 3 }];
  assert.deepEqual(stripRollTarget(reqd, 0), { id: "a", req: 3 });
  assert.deepEqual(stripRollTarget(reqd, 1), { id: "a", req: null });
  // Empty input.
  assert.equal(stripRollTarget([], 0), null);
});

test("glyphStrip windows whole rows when the block wraps over rows", () => {
  const s = glyphStrip(stripRows(20), "i10", 3, 2);
  assert.deepEqual(s.rows.map((row) => row.map((c) => c.id ?? "\u2026")), [
    ["\u2026", "i9", "i10"],
    ["i11", "i12", "\u2026"],
  ]);
  assert.equal(s.cutLeft, true);
  assert.equal(s.cutRight, true);
});

test("the full-screen strip block never takes more than STRIP_ROWS rows", () => {
  // The full-screen viewer passes STRIP_ROWS as the strip's row cap (one):
  // a long run windows and elides instead of wrapping past the cap and
  // shoving the header and content further down.
  assert.equal(STRIP_ROWS, 1);
  for (const width of [3, 20, 200]) {
    const s = glyphStrip(stripRows(500), "i250", width, STRIP_ROWS);
    assert.ok(s.rows.length <= STRIP_ROWS, `width ${width} gave ${s.rows.length} rows`);
    assert.ok(s.rows.every((row) => row.length <= width));
  }
});

test("stripRowJump hops exactly one panel row of strip cells", () => {
  const items = stripRows(50);
  assert.deepEqual(stripRowJump(items, "i10", 10, 1), { id: "i20", req: null });
  assert.deepEqual(stripRowJump(items, "i10", 10, -1), { id: "i0", req: null });
  assert.deepEqual(stripRowJump(items, "i25", 10, 1), { id: "i35", req: null });
  assert.deepEqual(stripRowJump(items, "i25", 10, -1), { id: "i15", req: null });
});

test("stripRowJump lands on the strip's start/end when no whole row is left", () => {
  const items = stripRows(50);
  // 5 glyphs from the right end: no whole 10-glyph row after -> the end.
  assert.deepEqual(stripRowJump(items, "i45", 10, 1), { id: "i49", req: null });
  // 4 glyphs from the left end: no whole row before -> the start.
  assert.deepEqual(stripRowJump(items, "i4", 10, -1), { id: "i0", req: null });
  // Exactly a row away lands on the end glyph itself.
  assert.deepEqual(stripRowJump(items, "i39", 10, 1), { id: "i49", req: null });
  assert.deepEqual(stripRowJump(items, "i9", 10, -1), { id: "i0", req: null });
});

test("stripRowJump anchors an unknown item at the newest end, empty input null", () => {
  assert.deepEqual(stripRowJump(stripRows(5), "zzz", 2, -1), { id: "i2", req: null });
  assert.deepEqual(stripRowJump(stripRows(5), "zzz", 2, 1), { id: "i4", req: null });
  assert.equal(stripRowJump([], "i0", 3, 1), null);
});

test("stripRowJump counts separator cells and lands on request cards", () => {
  // stripRun: `:` req1, a, b, ` | ` (3 cells), `:` req2, c, d.
  const items = [
    { id: "a", icon: ">", turn: 1, req: 1 },
    { id: "b", icon: ">", turn: 1, req: 1 },
    { id: "c", icon: ">", turn: 2, req: 2 },
    { id: "d", icon: ">", turn: 2, req: 2 },
  ];
  // A row counts screen cells, not items: 3 cells from `a` land inside the
  // separator run and snap forward to the req2 marker -> its request card.
  assert.deepEqual(stripRowJump(items, "a", 3, 1), { id: "c", req: 2 });
  assert.deepEqual(stripRowJump(items, "c", 3, -1), { id: "b", req: null });
  // The card's own id flags its `:` marker (like glyphStrip).
  assert.deepEqual(stripRowJump(items, "req:2", 3, -1), { id: "b", req: null });
  // The oldest stop is itself a marker: a hop past the start stays on it.
  assert.deepEqual(stripRowJump(items, "req:1", 3, -1), { id: "a", req: 1 });
});

test("glyphStrip grows into the room an uncut end leaves over", () => {
  // At the list end only the left `…` is drawn, so the window widens by
  // the freed cell (i2-i5, not i3-i5).
  const end = glyphStrip(stripRows(6), "i5", 5);
  assert.deepEqual(end.rows[0].map((c) => c.id ?? "\u2026"), ["\u2026", "i2", "i3", "i4", "i5"]);
  assert.equal(end.cutLeft, true);
  assert.equal(end.cutRight, false);
  // Mirror case at the list start.
  const start = glyphStrip(stripRows(5), "i0", 4);
  assert.deepEqual(start.rows[0].map((c) => c.id ?? "\u2026"), ["i0", "i1", "i2", "\u2026"]);
  assert.equal(start.cutLeft, false);
  assert.equal(start.cutRight, true);
});

test("glyphStrip keeps just the current glyph in the narrowest row", () => {
  const s = glyphStrip(stripRows(5), "i2", 3);
  assert.deepEqual(s.rows[0].map((c) => c.id ?? "\u2026"), ["\u2026", "i2", "\u2026"]);
  assert.equal(s.cutLeft, true);
  assert.equal(s.cutRight, true);
});

test("glyphStrip anchors an unknown item at the newest end, empty input empty", () => {
  const s = glyphStrip(stripRows(5), "zzz", 4);
  const flat = s.rows.flat();
  assert.equal(flat[flat.length - 1].id, "i4");
  assert.equal(s.cutLeft, true);
  assert.equal(s.cutRight, false);
  assert.deepEqual(glyphStrip([], "i0", 10), { rows: [], cutLeft: false, cutRight: false, start: 0, end: 0, total: 0 });
});

test("glyphStrip marks task boundaries with muted \" | \" separator cells", () => {
  const items = [
    { id: "a", icon: ">", turn: 1 },
    { id: "b", icon: ">", turn: 1 },
    { id: "c", icon: ">", turn: 2 },
    { id: "d", icon: ">", turn: 2 },
    { id: "e", icon: ">", turn: 3 },
  ];
  const s = glyphStrip(items, "c", 20);
  // One " | " per prompt switch (three 1-cell cells); never before the
  // first action.
  assert.deepEqual(s.rows.flat().map((c) => c.id ?? c.glyph), [
    "a",
    "b",
    " ",
    "|",
    " ",
    "c",
    "d",
    " ",
    "|",
    " ",
    "e",
  ]);
  // Separators are never clickable, current or tiled.
  for (const cell of s.rows.flat().filter((c) => c.sep)) {
    assert.equal(cell.id, undefined);
    assert.equal(cell.current, false);
    assert.equal(cell.heat, null);
    assert.equal(cell.tone, "muted");
  }
  assert.equal(s.rows.flat().filter((c) => c.sep).length, 6);
  // A single-task run has no separators at all.
  assert.equal(glyphStrip(stripRows(4), "i0", 10).rows.flat().filter((c) => c.sep).length, 0);
  // A window edge that lands inside a ` | ` run snaps back to the whole
  // run — no half-cut separator ever abuts a `…`.
  const win = glyphStrip(items, "e", 8, 1);
  assert.deepEqual(win.rows[0].map((c) => c.id ?? c.glyph), ["\u2026", "c", "d", " ", "|", " ", "e"]);
});

test("glyphStrip puts the \" | \" before the : that initiates the next task", () => {
  const items = [
    { id: "a", icon: ">", turn: 1, req: 1 },
    { id: "b", icon: "r", turn: 1, req: 1 },
    { id: "c", icon: ">", turn: 2, req: 2 },
  ];
  const s = glyphStrip(items, "a", 20);
  // c opens a new task inside its own request batch: the ` | ` run lands
  // on c's request marker — first the separator, then the `:`. And no
  // separator ever precedes the very first marker (the stream starts on
  // one).
  assert.deepEqual(s.rows.flat().map((cell) => cell.glyph), [
    ":",
    ">",
    "r",
    " ",
    "|",
    " ",
    ":",
    ">",
  ]);
  assert.deepEqual(s.rows.flat().filter((cell) => cell.req != null).map((cell) => cell.req), [1, 2]);
  assert.equal(s.rows.flat().filter((cell) => cell.sep).length, 3);
});

test("glyphStrip elision markers jump to the action at their end", () => {
  const s = glyphStrip(stripRows(9), "i4", 5);
  // Both ends clipped: the corner markers know the sequence's first and
  // last action, so a click can take the viewer there.
  assert.equal(s.rows[0][0].marker, true);
  assert.equal(s.rows[0][0].jump, "i0");
  assert.equal(s.rows[0][4].marker, true);
  assert.equal(s.rows[0][4].jump, "i8");
  // One clipped end still carries its jump id.
  assert.equal(glyphStrip(stripRows(6), "i5", 5).rows[0][0].jump, "i0");
});

const timed = (id, turn, ms) => ({ id, icon: ">", turn, start: 1792461886798, end: 1792461886798 + ms });

test("glyphHeat ramps each task's runs on its own scale", () => {
  // Turn 1: 1s vs 10s; turn 2: 200ms vs 500ms. The 500ms run is the
  // slowest OF ITS TASK and so tiles as hot as the 10s run — exactly the
  // tile its sidebar glyph wears.
  const items = [timed("a", 1, 1000), timed("b", 1, 10000), timed("c", 2, 200), timed("d", 2, 500)];
  assert.deepEqual(glyphHeat(items), [0, 1, 0, 1]);
  // A task with a single timed run has a degenerate window: the bright end.
  assert.deepEqual(glyphHeat([timed("only", 7, 250)]), [1]);
});

test("glyphHeat leaves questions, in-flight and untimed glyphs untiled", () => {
  const items = [
    { id: "q", icon: "?", turn: 1, start: 1792461886798, end: 1792461886798 + 8000 }, // red tone
    { id: "x", icon: "X", turn: 1, start: 1792461886798, end: 1792461886798 + 8000 }, // red tone
    { id: "wait", icon: "\u2026", turn: 1, start: 1792461886798, end: 1792461886798 + 8000 }, // yellow
    { id: "bare", icon: ">", turn: 1 }, // no timing
    { id: "reply", icon: "\u00bb", turn: 1, start: 1792461886798, end: 1792461886798 + 16000 }, // main text
  ];
  // The bounds count every timed action (any tone), so the reply is the
  // slowest of its task and glows full red; the rest stay plain.
  assert.deepEqual(glyphHeat(items), [null, null, null, null, 1]);
  // Nothing timed anywhere means no tiles at all; odd input yields [].
  assert.deepEqual(glyphHeat([{ id: "n", icon: ">" }, { id: "m", icon: ">", turn: 2 }]), [null, null]);
  assert.deepEqual(glyphHeat([]), []);
  assert.deepEqual(glyphHeat(undefined), []);
});

test("glyphStrip cells carry their glyphHeat tile value", () => {
  const items = [timed("i0", 1, 1000), timed("i1", 1, 10000)];
  const s = glyphStrip(items, "i1", 10);
  assert.deepEqual(s.rows[0].map((c) => c.heat), [0, 1]);
  // The `…` markers are never tiled.
  const w = glyphStrip(stripRows(5), "i2", 3);
  assert.equal(w.rows[0][0].marker, true);
  assert.equal(w.rows[0][0].heat, null);
});

test("task and subagent items carry the recorded child session id", () => {
  const items = activityItems([
    msg([
      {
        type: "tool",
        tool: "task",
        state: { status: "completed", input: { subagent_type: "doer" }, metadata: { sessionID: "ses_child" } },
      },
      {
        type: "tool",
        tool: "subagent",
        state: { status: "completed", input: { agent: "reviewer" }, metadata: { childID: "ses_child2" } },
      },
      {
        type: "tool",
        tool: "read",
        state: { status: "completed", input: { filePath: "a.mjs" }, metadata: { sessionID: "ses_other" } },
      },
      {
        type: "tool",
        tool: "task",
        state: { status: "completed", input: { subagent_type: "doer" } },
      },
      {
        type: "tool",
        tool: "task",
        state: { status: "completed", input: { subagent_type: "doer" }, metadata: { sessionID: "  " } },
      },
    ]),
  ]);
  // The host records the child session in the tool result metadata; only
  // task/subagent calls own one, and a blank id is no reference at all.
  assert.equal(items[0].childSessionID, "ses_child");
  assert.equal(items[1].childSessionID, "ses_child2");
  assert.equal(items[2].childSessionID, null);
  assert.equal(items[3].childSessionID, null);
  assert.equal(items[4].childSessionID, null);
});

test("subagentCostText labels the child session's recorded total", () => {
  const item = { childSessionID: "ses_child" };
  assert.equal(subagentCostText(item, 0.012), "subagent cost 1.2¢");
  assert.equal(subagentCostText(item, 0), "subagent cost $0");
  assert.equal(subagentCostText(item, 1.234), "subagent cost $1.23");
  for (const cost of [undefined, null, -1, NaN, Infinity, "0.1"]) {
    assert.equal(subagentCostText(item, cost), "");
  }
  // No recorded child session means no subagent cell at all.
  assert.equal(subagentCostText({}, 1.234), "");
  assert.equal(subagentCostText(undefined, 1.234), "");
});
