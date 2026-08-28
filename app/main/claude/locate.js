"use strict";
/* Finding the Claude Code executable.
 *
 * Claude Code ships as a native binary, so `where`/`which` is the primary
 * route with the documented install location as a fallback. The return value
 * is a launcher — {command, baseArgs} — rather than a bare path, for two
 * reasons:
 *
 *   1. On Windows the resolved entry may be a `.cmd`/`.bat` shim, which Node
 *      refuses to spawn without a shell. An `.exe` is preferred when one is
 *      on PATH, and the shell flag is only set when it is actually needed.
 *   2. The tests need to point the manager at a stand-in executable. A
 *      launcher object is the seam that makes that possible without the
 *      production code knowing anything about tests.
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const WIN = process.platform === "win32";
const SHIM = /\.(cmd|bat)$/i;

function launcher(file, source){
  return { command: file, baseArgs: [], useShell: WIN && SHIM.test(file), source };
}

/* PATH lookup. `where` can return several lines (claude.exe and claude.cmd
   side by side); a real executable beats a shim, so they are ranked rather
   than taking the first hit. */
function fromPath(){
  const probe = spawnSync(WIN ? "where" : "which", ["claude"], { encoding: "utf8" });
  if (probe.status !== 0) return null;
  const hits = String(probe.stdout).split(/\r?\n/)
    .map(s => s.trim()).filter(Boolean)
    .filter(f => { try { return fs.statSync(f).isFile(); } catch { return false; } });
  if (!hits.length) return null;
  return hits.find(f => !SHIM.test(f)) || hits[0];
}

function locateClaude(explicit){
  const tried = [];
  const check = (file, source) => {
    if (!file) return null;
    tried.push(file);
    try { return fs.statSync(file).isFile() ? launcher(file, source) : null; } catch { return null; }
  };

  return check(explicit, "explicit")
      || check(process.env.RESEARCH_OS_CLAUDE_PATH, "RESEARCH_OS_CLAUDE_PATH")
      || check(path.join(os.homedir(), ".local", "bin", WIN ? "claude.exe" : "claude"), "install-dir")
      || check(fromPath(), "PATH")
      || null;
}

/* Where Claude Code keeps its conversations. Used for one thing only: an
   advisory "is this session actually on disk" check after creation. It is
   never parsed, never written, and no product behaviour depends on it —
   resumability is decided by `--resume` succeeding, not by this. */
function conversationStore(){
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(base, "projects");
}

/* Session ids are UUIDs, so a filename match across all project folders is
   unambiguous and does not depend on how Claude encodes a cwd into a folder
   name — an encoding we do not control and must not hard-code. */
function conversationOnDisk(sessionId){
  const root = conversationStore();
  let dirs;
  try { dirs = fs.readdirSync(root); } catch { return null; }   // null = cannot tell
  for (const d of dirs){
    try {
      if (fs.statSync(path.join(root, d, sessionId + ".jsonl")).isFile()) return true;
    } catch {}
  }
  return false;
}

module.exports = { locateClaude, conversationOnDisk, conversationStore };
