"use strict";
/* Extension → node type, as data rather than a conditional tree (§16).
 * Adding a type is one row. Anything unrecognised still becomes a `file`
 * node, so no artefact Claude produces is ever dropped on the floor. */

const MAP = {
  // code
  ".py": "file", ".js": "file", ".ts": "file", ".tsx": "file", ".jsx": "file",
  ".r": "file", ".jl": "file", ".sh": "file", ".sql": "file", ".rs": "file",
  ".go": "file", ".java": "file", ".c": "file", ".cpp": "file", ".h": "file",
  // notebooks and prose
  ".ipynb": "experiment",   // a notebook IS an experiment record
  ".md": "note", ".txt": "note", ".rst": "note",
  // papers
  ".pdf": "paper",
  // data
  ".csv": "file", ".tsv": "file", ".json": "file", ".parquet": "file",
  ".yaml": "file", ".yml": "file", ".npy": "file", ".npz": "file",
  // images and diagrams
  ".png": "diagram", ".jpg": "diagram", ".jpeg": "diagram",
  ".gif": "diagram", ".webp": "diagram", ".svg": "diagram"
};

const KIND = {
  ".py":"Python source", ".ipynb":"Jupyter notebook", ".md":"Markdown document",
  ".csv":"CSV dataset", ".tsv":"TSV dataset", ".json":"JSON data",
  ".pdf":"PDF document", ".png":"image", ".jpg":"image", ".jpeg":"image",
  ".svg":"vector image", ".txt":"text file", ".yaml":"YAML config",
  ".yml":"YAML config", ".parquet":"Parquet dataset", ".sql":"SQL script",
  ".sh":"shell script", ".js":"JavaScript source", ".ts":"TypeScript source"
};

/* Files that are noise from a research point of view. Watching a workspace
   that contains a virtualenv or a .git directory would otherwise bury the
   graph in thousands of irrelevant nodes. */
const IGNORED_DIRS = new Set([
  ".git", ".hg", "node_modules", "__pycache__", ".venv", "venv", "env",
  ".ipynb_checkpoints", ".pytest_cache", ".mypy_cache", "dist", "build",
  ".claude", ".vscode", ".idea", "site-packages", ".cache"
]);

const IGNORED_FILES = /(^\.|~$|\.tmp$|\.swp$|\.pyc$|\.log$|\.lock$|^mcp-config\.json$)/i;

const ext = (p) => {
  const i = p.lastIndexOf(".");
  return i > 0 ? p.slice(i).toLowerCase() : "";
};

function nodeTypeForPath(relPath){
  return MAP[ext(relPath)] || "file";
}

function kindLabel(relPath){
  return KIND[ext(relPath)] || "file";
}

function shouldIgnore(relPath){
  const parts = relPath.split("/");
  if (parts.some(p => IGNORED_DIRS.has(p))) return true;
  return IGNORED_FILES.test(parts[parts.length - 1]);
}

/* A conservative, factual description. We deliberately do NOT infer what the
   file is about — inventing semantic content for a file we have not read is
   exactly the kind of fabricated provenance the architecture forbids. The
   user (or a later phase) can replace it. */
function initialDescription({ relPath, chatTitle }){
  const what = kindLabel(relPath);
  const where = chatTitle ? ` during the chat "${chatTitle}"` : "";
  return `${what} at ${relPath}, created${where} by Claude Code. Description not yet reviewed.`;
}

module.exports = { nodeTypeForPath, kindLabel, shouldIgnore, initialDescription, ext, MAP };
