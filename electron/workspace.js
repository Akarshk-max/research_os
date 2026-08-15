"use strict";
/* Project workspaces.
 *
 * A project owns exactly one directory on disk. Claude Code sessions for that
 * project run with it as cwd, and the file watcher watches it. Everything here
 * is about making that boundary hold: a path that escapes the workspace is
 * rejected rather than clamped, because silently rewriting a path is how a
 * chat in project A ends up writing into project B.
 */

const fs = require("node:fs");
const path = require("node:path");

const slug = (s) => (s || "project")
  .normalize("NFKD").replace(/[^\w\s-]/g, "").trim()
  .replace(/\s+/g, "-").toLowerCase().slice(0, 48) || "project";

/* Default root. Kept out of Electron's userData so a researcher can find,
   open and back up their own files with ordinary tools. */
function defaultRoot(homeDir){
  return path.join(homeDir, "ResearchOS", "projects");
}

/* Resolving a path that does not exist yet must still normalise the parts that
   DO exist, or a long-form base gets compared against a short-form target and
   a perfectly legal path is rejected. Windows 8.3 names make this concrete:
   `C:\Users\RESEAR~1\...` and `C:\Users\Research User\...` are the same place.
   So: realpath the nearest existing ancestor, then re-append the remainder. */
function resolveDeep(p){
  const abs = path.resolve(p);
  const real = (q) => fs.realpathSync.native ? fs.realpathSync.native(q) : fs.realpathSync(q);
  let head = abs;
  const tail = [];
  for (;;){
    try { return path.join(real(head), ...tail); }
    catch {
      const parent = path.dirname(head);
      if (parent === head) return abs;      // reached the root; nothing resolvable
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

/* The returned path is CANONICAL (long-form, symlinks resolved).
   This is not cosmetic: Claude Code checks a write against the directory the
   session was started in, and a Windows 8.3 short name like
   `C:\Users\RESEAR~1\...` does not match the long form it derives, so every
   write is denied with a path-pattern error. Canonicalising here is what makes
   file creation work at all. */
function ensureWorkspace({ project, root }){
  const dir = project.workspacePath && project.workspacePath.trim()
    ? project.workspacePath
    : path.join(root, `${slug(project.name)}-${project.id.slice(-8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return resolveDeep(dir);
}

/* True only if `target` is inside `base`. Uses resolved real paths so a
   symlink or `..` cannot smuggle a write out of the workspace. On Windows the
   comparison is case-insensitive, and 8.3 short names resolve to their long
   form — the spike showed short paths appear in real environments. */
function isInside(base, target){
  const b = resolveDeep(base), t = resolveDeep(target);
  const rel = path.relative(b, t);
  if (rel === "") return true;
  const escaped = rel.startsWith("..") || path.isAbsolute(rel);
  if (!escaped) return true;
  // case-insensitive retry for Windows
  if (process.platform === "win32"){
    const rel2 = path.relative(b.toLowerCase(), t.toLowerCase());
    return rel2 !== "" && !rel2.startsWith("..") && !path.isAbsolute(rel2);
  }
  return false;
}

/* Workspace-relative path, in POSIX form so it is stable across machines and
   usable as the unique key for a file node. */
function toRelPath(base, target){
  if (!isInside(base, target)) return null;
  const rel = path.relative(resolveDeep(base), resolveDeep(target));
  return rel.split(path.sep).join("/");
}

module.exports = { defaultRoot, ensureWorkspace, isInside, toRelPath, slug };
