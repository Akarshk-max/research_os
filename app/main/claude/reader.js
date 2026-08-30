"use strict";
/* ClaudeSessionReader — Claude Code's session log, read as the source of truth.
 *
 * Research OS keeps no second copy of the conversation. The chat row holds a
 * session id and a working directory; everything else — messages, branches,
 * tool activity, title — is reconstructed on demand from the file Claude
 * already maintains:
 *
 *     <config>/projects/<encoded-cwd>/<session-id>.jsonl
 *
 * The encoding was established by measurement: every non-alphanumeric character
 * in the absolute cwd becomes "-". Resume is scoped the same way, which is why
 * a session cannot be found from a different directory.
 *
 * Claude's files are only ever READ. Nothing here writes to them.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { buildTree, activeBranch, branches, branchPoints, pathToRoot,
        retainedNodes, classifyForks } = require("./tree");
const { toMessages, dialogueOnly, messageText } = require("./conversation");
const { toolEventsFrom, fileRelations } = require("./tools");

const blocksOfRecord = (record) =>
  Array.isArray(record?.message?.content) ? record.message.content : [];

/* Never hard-code a home directory: CLAUDE_CONFIG_DIR relocates the whole
   store, and the tests rely on that to stay away from real data. */
function configDir(env = process.env){
  return env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}
const projectsDir = (env) => path.join(configDir(env), "projects");

/* Measured encoding of a working directory into a folder name. */
const encodeCwd = (cwd) => path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");

function makeReader({ env = process.env } = {}){
  /* file -> { mtimeMs, size, view }. Claude appends as the session runs, so
     both mtime and size are checked; either changing invalidates. */
  const cache = new Map();

  /* The expected location for a session. `found` distinguishes "we know where
     it should be" from "it is there". */
  function sessionFile(sessionId, cwd){
    if (!sessionId) return { file: null, found: false, reason: "no session id" };
    const dir = path.join(projectsDir(env), encodeCwd(cwd || "."));
    const file = path.join(dir, sessionId + ".jsonl");
    try {
      const st = fs.statSync(file);
      return { file, found: st.isFile(), dir, mtimeMs: st.mtimeMs, size: st.size };
    } catch { /* fall through to the relocation search */ }

    /* The expected folder is derived from the cwd we were given, but the file
       does not always stay there: opening a session in the desktop app
       re-serialises it into the folder for the canonical spelling of the same
       directory, which differs when the path was given in 8.3 short form.
       Measured, not hypothetical. A session id is a UUID, so a filename match
       anywhere in the store is unambiguous. */
    const relocated = findAnywhere(sessionId);
    if (relocated) return { ...relocated, dir, expectedFile: file, relocated: true };

    return { file, found: false, dir,
             reason: "no session log for this working directory" };
  }

  function findAnywhere(sessionId){
    const root = projectsDir(env);
    let dirs;
    try { dirs = fs.readdirSync(root); } catch { return null; }
    for (const d of dirs){
      const candidate = path.join(root, d, sessionId + ".jsonl");
      try {
        const st = fs.statSync(candidate);
        if (st.isFile())
          return { file: candidate, found: true, mtimeMs: st.mtimeMs, size: st.size };
      } catch { /* keep looking */ }
    }
    return null;
  }

  function readRecords(file){
    const text = fs.readFileSync(file, "utf8");
    const records = [];
    let skipped = 0;
    for (const line of text.split("\n")){
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); }
      catch { skipped++; }          // a partially flushed final line while live
    }
    return { records, skipped };
  }

  /* custom-title -> latest ai-title -> last prompt -> caller's fallback.
     Both title kinds are appended repeatedly (up to 145 times in one session),
     so the LAST of each is the current one. */
  function resolveTitle(records, fallback){
    let custom = null, ai = null, prompt = null;
    for (const r of records){
      if (r.type === "custom-title" && r.customTitle) custom = r.customTitle;
      else if (r.type === "ai-title" && r.aiTitle) ai = r.aiTitle;
      else if (r.type === "last-prompt" && r.lastPrompt) prompt = r.lastPrompt;
    }
    if (custom) return { title: custom, source: "custom-title" };
    if (ai) return { title: ai, source: "ai-title" };
    if (prompt){
      const one = String(prompt).replace(/\s+/g, " ").trim();
      return { title: one.length > 60 ? one.slice(0, 57) + "…" : one, source: "last-prompt" };
    }
    return { title: fallback || "Untitled", source: "fallback" };
  }

  /* The whole view. Everything downstream is derived from this one parse. */
  function buildView(records, { sessionId, cwd, fallbackTitle, file, skipped }){
    const tree = buildTree(records);
    /* The conversation is a retained SET, not a single path: parallel tool
       calls are siblings, so walking one root->leaf path drops the results of
       every call but the last. Only genuinely abandoned continuations are
       excluded here — see classifyForks in tree.js. */
    const branchNodes = retainedNodes(tree);
    const messages = toMessages(branchNodes);
    const activeRecords = branchNodes.map(n => n.record);

    /* Tool events come from the retained records: an abandoned branch's file
       operations did happen, but attributing them to the live conversation
       would misreport what this chat currently is. The tree keeps them. */
    const events = toolEventsFrom(activeRecords);
    const { title, source } = resolveTitle(records, fallbackTitle);

    const first = activeRecords.find(r => r.timestamp);
    const last = [...activeRecords].reverse().find(r => r.timestamp);

    return {
      sessionId,
      cwd,
      file,
      title,
      titleSource: source,
      activeLeafUuid: tree.activeLeafUuid,
      leafSource: tree.leafSource,
      /* Structure, not just a list — abandoned branches are preserved. */
      branches: branches(tree),
      branchPoints: branchPoints(tree),
      roots: tree.roots.map(n => n.uuid),
      orphanCount: tree.orphans.length,
      counts: {
        records: tree.recordCount,
        chainRecords: tree.chainCount,
        retainedRecords: branchNodes.length,
        unparsableLines: skipped,
        messages: messages.length,
        toolEvents: events.length
      },
      messages,
      toolEvents: events,
      /* The committed side of reconciliation: every retained record reduced to
         its identity. Small on purpose — no content, no tool payloads — so the
         reconciler can join on uuid without a second parse of the file and
         without shipping the conversation twice. */
      committedIndex: branchNodes.map(n => ({
        uuid: n.uuid,
        type: n.record.type ?? null,
        messageId: n.record.message?.id ?? null,
        toolUseIds: blocksOfRecord(n.record)
          .filter(b => b?.type === "tool_use").map(b => b.id).filter(Boolean),
        toolResultIds: blocksOfRecord(n.record)
          .filter(b => b?.type === "tool_result").map(b => b.tool_use_id).filter(Boolean)
      })),
      files: fileRelations(events),
      startedAt: first?.timestamp ?? null,
      updatedAt: last?.timestamp ?? null,
      /* Facts worth showing, all straight off the records. */
      model: [...new Set(activeRecords.map(r => r.message?.model).filter(Boolean))],
      version: [...new Set(records.map(r => r.version).filter(Boolean))],
      gitBranch: [...new Set(records.map(r => r.gitBranch).filter(Boolean))],
      entrypoint: [...new Set(records.map(r => r.entrypoint).filter(Boolean))]
    };
  }

  function readSession({ sessionId, cwd, fallbackTitle } = {}){
    const loc = sessionFile(sessionId, cwd);
    if (!loc.found)
      return { available: false, sessionId, cwd, file: loc.file,
               reason: loc.reason || "session log not found",
               title: fallbackTitle || "Untitled", messages: [], toolEvents: [],
               branches: [], files: { files: [], read: [], modified: [], created: [], executed: [] },
               counts: { records: 0 } };

    const hit = cache.get(loc.file);
    if (hit && hit.mtimeMs === loc.mtimeMs && hit.size === loc.size)
      return hit.view;

    const { records, skipped } = readRecords(loc.file);
    const view = { available: true,
                   ...buildView(records, { sessionId, cwd, fallbackTitle, file: loc.file, skipped }) };
    cache.set(loc.file, { mtimeMs: loc.mtimeMs, size: loc.size, view });
    return view;
  }

  /* Cheap path for the canvas, which wants a name and nothing else. Still goes
     through the cache, so listing many chats parses each file at most once. */
  function readTitle({ sessionId, cwd, fallbackTitle } = {}){
    const view = readSession({ sessionId, cwd, fallbackTitle });
    return { title: view.title, source: view.titleSource ?? "fallback",
             available: view.available !== false };
  }

  function reconstructTree({ sessionId, cwd } = {}){
    const loc = sessionFile(sessionId, cwd);
    if (!loc.found) return null;
    return buildTree(readRecords(loc.file).records);
  }

  function getActiveBranch({ sessionId, cwd } = {}){
    const tree = reconstructTree({ sessionId, cwd });
    return tree ? activeBranch(tree) : [];
  }

  /* One named branch, live or abandoned, as logical messages. */
  function readBranch({ sessionId, cwd, leafUuid } = {}){
    const tree = reconstructTree({ sessionId, cwd });
    if (!tree) return { available: false, messages: [] };
    const target = leafUuid || tree.activeLeafUuid;
    const nodes = pathToRoot(tree, target);
    return { available: true, leafUuid: target,
             active: target === tree.activeLeafUuid,
             messages: toMessages(nodes) };
  }

  return { sessionFile, readSession, readTitle, reconstructTree, getActiveBranch,
           readBranch, resolveTitle, encodeCwd, configDir: () => configDir(env),
           invalidate(file){ if (file) cache.delete(file); else cache.clear(); },
           get cacheSize(){ return cache.size; } };
}

module.exports = { makeReader, encodeCwd, configDir, dialogueOnly, messageText };
