"use strict";
/* Two things the synthetic fixtures cannot prove:
 *
 *   1. that "Open in Claude Code" resumes THIS session in THIS directory
 *   2. that the reconstruction survives contact with real Claude Code data
 *
 * The second reads whatever sessions exist on this machine, read-only, and
 * skips cleanly on a machine that has none. Nothing is printed from them: the
 * assertions are structural, so no private conversation reaches the output.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { openInTerminal, desktopResumeUri } = require("../app/main/claude/openin");
const { makeReader, encodeCwd } = require("../app/main/claude/reader");
const { buildTree, activeBranch, branches, branchPoints,
        retainedNodes, classifyForks } = require("../app/main/claude/tree");
const { toMessages } = require("../app/main/claude/conversation");
const { toolEventsFrom, fileRelations } = require("../app/main/claude/tools");

const blocksOf = (r) => Array.isArray(r?.message?.content) ? r.message.content : [];

/* ------------------------------------------------- open in Claude Code */
test("Open in Claude Code resumes the same session, in its own directory", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ros-open-"));
  try {
    const r = openInTerminal({ claudePath: "/opt/claude", sessionId: "sid-abc",
                               cwd, dryRun: true });
    const script = r.scriptBody || r.argv.join(" ");

    assert.equal(r.command, "claude --resume sid-abc");
    assert.ok(script.includes("--resume sid-abc"), "it must resume, not start fresh");
    assert.ok(script.includes(cwd), "resume is cwd-scoped, so the directory must be set");
    assert.ok(!script.includes("--fork-session"), "forking would create a NEW session");
    assert.ok(!/claude-cli:\/\//.test(script),
              "the deep-link grammar is undocumented and must not be relied on");

    if (process.platform === "win32"){
      /* The regression: quoting the whole command inline made Node escape the
         inner quotes, and cmd tried to run `\"Claude Code\"` as a program.
         The command now lives in a script file, so spawn receives exactly one
         path argument and has nothing to mangle. */
      assert.deepEqual(r.argv.slice(0, 4), ["cmd.exe", "/c", "start", ""],
                       "start needs an empty title argument before the script path");
      assert.equal(r.argv.length, 5);
      assert.ok(r.argv[4].endsWith(".cmd"), "the last argument is the script path");
      assert.ok(!r.argv.some(a => a.includes('\\"')), "no escaped quotes may reach cmd");
      assert.ok(!script.includes("&&"), "no shell operator that cmd could split on");
      /* The claude path and the cwd sit on their own lines, each quoted once. */
      assert.ok(/^cd \/d "/m.test(script));
      assert.ok(/^"\/opt\/claude" --resume sid-abc$/m.test(script), script);
    }
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("Open in Claude Code refuses when the directory is gone", () => {
  assert.throws(
    () => openInTerminal({ claudePath: "/opt/claude", sessionId: "sid",
                           cwd: path.join(os.tmpdir(), "definitely-not-here-" + Date.now()),
                           dryRun: true }),
    /no longer exists/i);
});

test("Open in Claude Code refuses without a session", () => {
  assert.throws(() => openInTerminal({ claudePath: "/opt/claude", sessionId: null,
                                       cwd: os.tmpdir(), dryRun: true }),
                /no Claude Code session/i);
});

/* ---------------------------------------- the desktop app deep link */
/* The grammar is taken from the desktop app's own handler, which reads
   searchParams.get("session"), validates it against a UUID regex, and calls
   importCliSession(). Verified live: the session id is preserved and the
   conversation survives. */
test("the desktop deep link resumes this exact session", () => {
  const id = "f4da46f7-3f7e-4c9d-b651-2856ae80f3f7";
  const uri = desktopResumeUri(id);

  assert.equal(uri, "claude://resume?session=" + id);
  const parsed = new URL(uri);
  assert.equal(parsed.protocol, "claude:");
  assert.equal(parsed.searchParams.get("session"), id,
               "the app reads the id from the `session` parameter");
  assert.ok(!uri.includes("claude-cli://"),
            "the other handler's grammar is undocumented and must not be used");
});

test("the desktop deep link refuses an id the app would silently drop", () => {
  /* The app validates with /^[0-9a-f]{8}-...-[0-9a-f]{12}$/i and does nothing
     at all when it fails, so a bad id must be caught on this side where the
     user can be told. */
  assert.throws(() => desktopResumeUri("ch_not_a_uuid"), /UUID/i);
  assert.throws(() => desktopResumeUri(""), /no Claude Code session/i);
  assert.throws(() => desktopResumeUri("f4da46f7-3f7e-4c9d-b651"), /UUID/i);
  /* Upper case is valid — the app's regex is case-insensitive. */
  assert.ok(desktopResumeUri("F4DA46F7-3F7E-4C9D-B651-2856AE80F3F7"));
});

/* ------------------------------------------------ real Claude sessions */
function realSessions(limit = 8){
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
                         "projects");
  const out = [];
  let dirs;
  try { dirs = fs.readdirSync(root); } catch { return out; }
  for (const d of dirs){
    const dir = path.join(root, d);
    try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
    for (const f of fs.readdirSync(dir)){
      if (!f.endsWith(".jsonl")) continue;
      const file = path.join(dir, f);
      let size = 0;
      try { size = fs.statSync(file).size; } catch { continue; }
      /* Big enough to have real structure, small enough to parse quickly. */
      if (size > 20_000 && size < 4_000_000) out.push({ file, size, id: f.slice(0, -6) });
    }
  }
  return out.sort((a, b) => b.size - a.size).slice(0, limit);
}

const sessions = realSessions();

test("real Claude sessions reconstruct into a complete conversation", { skip: !sessions.length &&
     "no Claude Code sessions on this machine" }, () => {
  let checked = 0;

  for (const s of sessions){
    const records = fs.readFileSync(s.file, "utf8").split("\n").filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
    if (!records.length) continue;

    const tree = buildTree(records);
    const branch = activeBranch(tree);
    if (!branch.length) continue;
    checked++;

    /* The chain must be walkable end to end. */
    assert.ok(tree.nodes.size > 0, s.id + ": no chain records");
    assert.equal(branch[branch.length - 1].uuid, tree.activeLeafUuid,
                 s.id + ": the branch must end at the active leaf");

    /* Every node on the branch links to the one before it — the property the
       whole reconstruction depends on. */
    for (let i = 1; i < branch.length; i++)
      assert.equal(branch[i].parentUuid, branch[i - 1].uuid,
                   s.id + ": broken parent link at " + i);

    /* Session identity is consistent, and the filename is the session id. */
    const ids = new Set(records.map(r => r.sessionId).filter(Boolean));
    assert.ok(ids.has(s.id), s.id + ": records do not carry their own session id");

    /* Logical messages: no assistant message.id may appear twice, which is
       exactly what happens if records are not grouped. */
    const messages = toMessages(branch);
    const seen = new Set();
    for (const m of messages){
      if (m.kind !== "assistant" || !m.messageId) continue;
      assert.ok(!seen.has(m.messageId),
                s.id + ": assistant message " + m.messageId + " was split into several messages");
      seen.add(m.messageId);
    }

    /* Branches are enumerable and exactly one is live. */
    const all = branches(tree);
    assert.equal(all.filter(b => b.active).length, 1, s.id + ": exactly one live branch");

    /* Tool events and provenance must not throw on real data, and a failed
       tool must never produce a file relation. */
    const events = toolEventsFrom(branch.map(n => n.record));
    for (const e of events){
      /* A failed FILE tool changed nothing, so it must claim nothing. A failed
         COMMAND still ran — `npm test` exiting 1 is a real execution — so it
         stays EXECUTE and is flagged not-ok instead. */
      if (e.isError && e.file && e.file.operation !== "EXECUTE")
        assert.equal(e.file.operation, null,
          s.id + ": a failed " + e.toolName + " produced file provenance");
      if (e.isError && e.file?.operation === "EXECUTE")
        assert.equal(e.file.ok, false, s.id + ": a failed command must be flagged");
      if (e.file?.operation === "CREATE" || e.file?.operation === "MODIFY")
        assert.ok(e.structured, s.id + ": a write relation without a structured result");
    }
    const rel = fileRelations(events);
    assert.ok(Array.isArray(rel.read) && Array.isArray(rel.created));
    for (const f of rel.files)
      assert.ok(f.path && f.operations.length, s.id + ": a file entry with no operation");
  }

  assert.ok(checked > 0, "no real session could be reconstructed");
});

test("real sessions resolve a title", { skip: !sessions.length &&
     "no Claude Code sessions on this machine" }, () => {
  const reader = makeReader({});
  let withTitle = 0, total = 0;

  for (const s of sessions){
    const records = fs.readFileSync(s.file, "utf8").split("\n").filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    if (!records.length) continue;
    total++;
    const { title, source } = reader.resolveTitle(records, "Chat 1");
    assert.ok(typeof title === "string" && title.length > 0, s.id + ": empty title");
    assert.ok(["custom-title", "ai-title", "last-prompt", "fallback"].includes(source));
    if (source !== "fallback") withTitle++;
  }

  assert.ok(total > 0);
  /* Measured across the local corpus: 110 of 132 sessions carry a real title,
     and 126 have a prompt to fall back on. A run where none of the sampled
     sessions has one would mean the resolver is broken. */
  assert.ok(withTitle > 0, "no sampled session produced a real title");
});

test("the reader finds a real session by id and cwd", { skip: !sessions.length &&
     "no Claude Code sessions on this machine" }, () => {
  const reader = makeReader({});
  const s = sessions[0];
  /* Recover the cwd from the records rather than decoding the folder name —
     the encoding is lossy and cannot be reversed. */
  const first = fs.readFileSync(s.file, "utf8").split("\n").find(Boolean);
  const cwd = first ? JSON.parse(first).cwd : null;
  if (!cwd) return;

  const loc = reader.sessionFile(s.id, cwd);
  assert.equal(loc.found, true, "the encoded-cwd lookup must find the real file");
  assert.equal(path.resolve(loc.file), path.resolve(s.file));
  assert.equal(path.basename(path.dirname(loc.file)), encodeCwd(cwd));

  const view = reader.readSession({ sessionId: s.id, cwd, fallbackTitle: "Chat 1" });
  assert.equal(view.available, true);
  assert.ok(view.title.length > 0);
  assert.ok(view.counts.records > 0);
});

/* ------------------------------- Test 9: corpus regression + invariants */
/* The reconstruction is only correct if it holds against the real corpus, not
   just against fixtures. Baseline before the fork fix, measured through these
   same modules: 90.81% of tool results retained and 147 retained calls whose
   result existed on disk but had been dropped. */
test("Test 9 — the real corpus reconstructs without losing tool activity",
     { skip: !sessions.length && "no Claude Code sessions on this machine" }, () => {
  let chainRecords = 0, retained = 0;
  let resultsTotal = 0, resultsKept = 0, callsTotal = 0, callsKept = 0;
  let brokenPairs = 0, parallelForks = 0, alternativeForks = 0, newlyPruned = 0;
  let checked = 0;

  for (const s of sessions){
    const records = fs.readFileSync(s.file, "utf8").split("\n").filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    if (!records.length) continue;
    checked++;

    const tree = buildTree(records);
    const nodes = retainedNodes(tree);
    const kept = nodes.map(n => n.record);
    const keptUuids = new Set(nodes.map(n => n.uuid));

    chainRecords += tree.chainCount;
    retained += nodes.length;

    const { parallelForks: pf, alternativeForks: af, prunedRoots } = classifyForks(tree);
    parallelForks += pf.length;
    alternativeForks += af.length;

    /* INVARIANT 6: nothing the old single-path walk kept may now be dropped. */
    const oldPath = new Set(activeBranch(tree).map(n => n.uuid));
    for (const u of oldPath) if (!keptUuids.has(u)) newlyPruned++;

    /* every result present in the file, and every call */
    const resultsInFile = new Map();
    for (const n of tree.nodes.values())
      for (const b of blocksOf(n.record))
        if (b.type === "tool_result") resultsInFile.set(b.tool_use_id, n.uuid);
    for (const n of tree.nodes.values())
      for (const b of blocksOf(n.record)) if (b.type === "tool_use") callsTotal++;
    resultsTotal += resultsInFile.size;

    const keptResultIds = new Set();
    for (const r of kept)
      for (const b of blocksOf(r)){
        if (b.type === "tool_result"){ resultsKept++; keptResultIds.add(b.tool_use_id); }
        if (b.type === "tool_use") callsKept++;
      }

    /* INVARIANT 1: a retained call whose result exists in the file must have
       that result retained too. This is the assertion that would have caught
       the original bug. */
    for (const r of kept)
      for (const b of blocksOf(r))
        if (b.type === "tool_use" && resultsInFile.has(b.id) && !keptResultIds.has(b.id))
          brokenPairs++;

    /* INVARIANT 5: ordering is deterministic and matches file order. */
    const idx = nodes.map(n => n.index);
    for (let i = 1; i < idx.length; i++)
      assert.ok(idx[i] > idx[i - 1], s.id + ": retained records are not in file order");

    /* INVARIANT 4: genuine alternatives stay distinguishable. */
    assert.equal(branchPoints(tree).length, af.length,
                 s.id + ": branch points must be exactly the genuine alternatives");
    assert.equal(branches(tree).filter(b => !b.active).length, prunedRoots.size,
                 s.id + ": one branch entry per abandoned continuation");
  }

  assert.ok(checked > 0, "no real session could be reconstructed");

  const pct = (a, b) => b ? (100 * a / b) : 0;
  console.log("        corpus: " + checked + " sessions, " + chainRecords + " chain records");
  console.log("        retained records : " + retained + " (" + pct(retained, chainRecords).toFixed(2) + "%)");
  console.log("        tool calls kept  : " + callsKept + "/" + callsTotal);
  console.log("        tool results kept: " + resultsKept + "/" + resultsTotal +
              " (" + pct(resultsKept, resultsTotal).toFixed(2) + "%)");
  console.log("        forks: " + parallelForks + " parallel, " + alternativeForks + " genuine");

  /* INVARIANT 1 */
  assert.equal(brokenPairs, 0,
    "a retained tool call was left without its result — the original bug");
  /* INVARIANT 6 */
  assert.equal(newlyPruned, 0,
    "the fix must never drop a record the previous single-path walk retained");
  /* INVARIANT 2+3: parallel tool forks and annotations are not branches. */
  assert.ok(parallelForks > alternativeForks,
    "in real data, parallel tool forks vastly outnumber genuine alternatives");
  /* regression floor: the baseline was 90.81% */
  assert.ok(pct(resultsKept, resultsTotal) > 97,
    "tool-result retention regressed below the corrected baseline");
});
