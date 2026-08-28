"use strict";
/* Claude Code's session log is a TREE, not a list.
 *
 * Every record that takes part in the conversation carries `uuid` and
 * `parentUuid`. Conversations fork — a compaction, a rewind, a retry — so the
 * file contains branches that are no longer live alongside the one that is.
 *
 * Two rules, both established by measurement rather than assumption:
 *
 *   1. NEVER order by timestamp. 1,201 of 35,512 records in the local corpus
 *      have a timestamp earlier than the record before them. `parentUuid` is
 *      the only reliable structure.
 *
 *   2. `attachment` records ARE part of the chain. Excluding them breaks the
 *      links and manufactures orphans — with them included, orphan count across
 *      the corpus is zero.
 *
 * The live branch is found by walking UP from `last-prompt.leafUuid` to a root,
 * which reached a root in every session tested.
 */

/* Records that occupy a position in the tree. Everything else — ai-title,
   custom-title, last-prompt, mode, queue-operation — is a sidecar keyed only
   by sessionId and has no place in the chain. */
const isChainRecord = (r) => r && typeof r.uuid === "string";

function buildTree(records){
  const all = Array.isArray(records) ? records : [];
  const chain = all.filter(isChainRecord);

  /* File order is insertion order and matched chain order exactly in every
     session measured, so it is kept as the tie-breaker for siblings. */
  const nodes = new Map();
  chain.forEach((record, index) => {
    nodes.set(record.uuid, {
      uuid: record.uuid,
      parentUuid: record.parentUuid ?? null,
      type: record.type,
      index,
      record,
      children: []
    });
  });

  const roots = [];
  const orphans = [];
  for (const node of nodes.values()){
    if (node.parentUuid === null){ roots.push(node); continue; }
    const parent = nodes.get(node.parentUuid);
    if (!parent){
      /* A parent outside this file — a resumed session whose earlier records
         live elsewhere. Treated as a root so the branch is still reachable,
         but reported so callers know the history is partial. */
      orphans.push(node);
      roots.push(node);
      continue;
    }
    parent.children.push(node);
  }
  for (const node of nodes.values())
    node.children.sort((a, b) => a.index - b.index);
  roots.sort((a, b) => a.index - b.index);

  /* The live leaf. `last-prompt` is appended repeatedly; the last one wins.
     If it names a uuid this file does not contain, fall back to the last
     chain record, which walked to a root in every session tested. */
  const lastPrompts = all.filter(r => r?.type === "last-prompt");
  const recordedLeaf = lastPrompts.length ? lastPrompts[lastPrompts.length - 1].leafUuid : null;
  const anchored = recordedLeaf && nodes.has(recordedLeaf);

  /* `last-prompt` marks where the conversation was when that prompt was sent,
     which is not always where it ended: real sessions contain anchors that
     still have children because the turn continued afterwards. Following the
     most recent child forward lands on the true end of that thread, so the
     live branch really does terminate at a leaf. */
  function descend(uuid){
    let node = nodes.get(uuid);
    const seen = new Set();
    while (node && node.children.length && !seen.has(node.uuid)){
      seen.add(node.uuid);
      node = node.children[node.children.length - 1];
    }
    return node ? node.uuid : uuid;
  }

  const activeLeafUuid =
    anchored ? descend(recordedLeaf)
      : (chain.length ? chain[chain.length - 1].uuid : null);

  return {
    nodes,
    roots,
    orphans,
    activeLeafUuid,
    leafSource: anchored
              ? (activeLeafUuid === recordedLeaf ? "last-prompt" : "last-prompt+continued")
              : chain.length ? "last-record" : "none",
    recordedLeafUuid: recordedLeaf ?? null,
    recordCount: all.length,
    chainCount: chain.length
  };
}

/* Root -> leaf, by walking UP and reversing. Walking down would have to guess
   which child continues the conversation; walking up cannot. */
function pathToRoot(tree, leafUuid){
  const out = [];
  const seen = new Set();
  let node = tree.nodes.get(leafUuid);
  while (node && !seen.has(node.uuid)){
    seen.add(node.uuid);
    out.push(node);
    node = node.parentUuid ? tree.nodes.get(node.parentUuid) : null;
  }
  return out.reverse();
}

const activeBranch = (tree) =>
  tree.activeLeafUuid ? pathToRoot(tree, tree.activeLeafUuid) : [];

/* ------------------------------------------------------------------ forks
 *
 * `parentUuid` is NOT conversational ancestry, and treating it as such is the
 * bug this section exists to fix.
 *
 * Measured across 116 real sessions: Claude Code writes at most ONE `tool_use`
 * per record. An assistant message that calls three tools therefore becomes
 * three records sharing one `message.id`, and each call's result attaches to
 * the record that made it. The first result is a SIBLING of the second call,
 * not its descendant:
 *
 *     assistant [tool_use A]
 *        ├── assistant [tool_use B]      (same message.id)
 *        │      └── user [tool_result B]
 *        └── user [tool_result A]        <- a sibling, not on the path
 *
 * Walking a single root->leaf path through that shape silently discards the
 * first result. Across the corpus it cost 9.2% of all tool results and left
 * 147 retained calls looking permanently unanswered.
 *
 * So every fork is classified BEFORE anything is pruned. A child belongs to
 * its parent's turn when any of these holds — each one measured, none a
 * heuristic:
 *
 *   A. same assistant message: child.message.id === parent.message.id
 *   B. it answers a call the parent made: a tool_result whose tool_use_id is
 *      one of the parent's tool_use ids. The call sat in the IMMEDIATE parent
 *      in 3880 of 3880 observed results — never a grandparent.
 *   C. it is a `system` record. These are annotations (system:api_error
 *      appeared as a fork child 12 times); an annotation is not an
 *      alternative continuation.
 *
 * Only a fork where NO child qualifies is a genuine conversational
 * alternative, and only there does the active leaf decide what survives.
 */

const blocksOf = (record) =>
  Array.isArray(record?.message?.content) ? record.message.content : [];
const toolUseIdsIn = (record) =>
  blocksOf(record).filter(b => b?.type === "tool_use").map(b => b.id).filter(Boolean);
const toolResultIdsIn = (record) =>
  blocksOf(record).filter(b => b?.type === "tool_result").map(b => b.tool_use_id).filter(Boolean);

/* Does this child continue the parent's logical turn, rather than start an
   alternative to it? */
function belongsToTurn(parentNode, childNode){
  const parent = parentNode.record, child = childNode.record;

  /* C — an annotation attached at a point in the conversation. */
  if (child.type === "system") return true;

  /* A — one assistant message written across several records. */
  const parentMessageId = parent.message?.id;
  if (parentMessageId && child.message?.id === parentMessageId) return true;

  /* B — the answer to a call this parent made. */
  const calls = new Set(toolUseIdsIn(parent));
  if (calls.size && toolResultIdsIn(child).some(id => calls.has(id))) return true;

  return false;
}

/* Splits the forks into the two kinds and works out what to drop.
   `prunedRoots` holds the uuid of each subtree that is genuinely abandoned. */
function classifyForks(tree){
  const activeUuids = new Set(
    tree.activeLeafUuid ? pathToRoot(tree, tree.activeLeafUuid).map(n => n.uuid) : []);

  const parallelForks = [], alternativeForks = [], prunedRoots = new Set();

  for (const node of tree.nodes.values()){
    if (node.children.length < 2) continue;

    const continuing = node.children.filter(child => belongsToTurn(node, child));
    const competing  = node.children.filter(child => !belongsToTurn(node, child));
    const entry = { uuid: node.uuid, type: node.type,
                    childUuids: node.children.map(c => c.uuid),
                    continuingUuids: continuing.map(c => c.uuid) };

    /* A genuine alternative needs at least TWO children competing to continue
       the conversation. One competing child is not a choice — it is simply how
       the conversation carried on, with something else (an annotation, or the
       rest of the same assistant message) attached at the same point. The
       common real shape is:

           user prompt
              ├── assistant [text]        <- the continuation
              └── system:api_error        <- an annotation

       which has exactly one competing child and is therefore not a branch. */
    if (competing.length < 2){
      parallelForks.push(entry);
      continue;
    }
    alternativeForks.push(entry);

    /* Of the competing children, keep the one the live conversation went
       through. A fork inside an already-abandoned subtree has no child on the
       active path; pruning nothing there is harmless because an ancestor has
       already been pruned. */
    if (!competing.some(c => activeUuids.has(c.uuid))) continue;
    for (const child of competing)
      if (!activeUuids.has(child.uuid)) prunedRoots.add(child.uuid);
  }

  return { parallelForks, alternativeForks, prunedRoots };
}

/* The conversation: every record except the genuinely abandoned subtrees.
 *
 * Ordered by file index rather than by a traversal, because file order matched
 * chain order with zero inversions in every session measured — and because
 * timestamps cannot be used (1,201 of 35,512 run backwards). */
function retainedNodes(tree){
  const { prunedRoots } = classifyForks(tree);

  const out = [];
  const stack = [...tree.roots].reverse();
  const seen = new Set();
  while (stack.length){
    const node = stack.pop();
    if (!node || seen.has(node.uuid) || prunedRoots.has(node.uuid)) continue;
    seen.add(node.uuid);
    out.push(node);
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
  return out.sort((a, b) => a.index - b.index);
}

/* Genuine alternative forks only. A parallel tool expansion is not a branch,
   and reporting it as one is what made a session look like it had a hundred
   branches when it had none. */
function branchPoints(tree){
  return classifyForks(tree).alternativeForks
    .map(f => ({ uuid: f.uuid, type: f.type, childUuids: f.childUuids }))
    .sort((a, b) => tree.nodes.get(a.uuid).index - tree.nodes.get(b.uuid).index);
}

/* The live conversation, plus one entry per GENUINELY abandoned continuation.
 *
 * Previously this returned one entry per leaf, so every parallel tool call —
 * whose result is a leaf — was reported as a branch. A single session showed
 * over a hundred "branches" while containing none. Only the children dropped
 * by classifyForks are real alternatives; abandoned ones are still listed,
 * because they are real history and readBranch() can display them. */
function branches(tree){
  const { prunedRoots } = classifyForks(tree);
  const activeUuids = new Set(activeBranch(tree).map(n => n.uuid));

  /* Follow a subtree to its furthest record, so a branch has a leaf to open. */
  const deepest = (uuid) => {
    let node = tree.nodes.get(uuid);
    const seen = new Set();
    while (node && node.children.length && !seen.has(node.uuid)){
      seen.add(node.uuid);
      node = node.children[node.children.length - 1];
    }
    return node ? node.uuid : uuid;
  };

  const out = [];
  if (tree.activeLeafUuid)
    out.push({ leafUuid: tree.activeLeafUuid, active: true,
               length: activeUuids.size, divergesAt: null,
               uuids: [...activeUuids] });

  for (const uuid of prunedRoots){
    const node = tree.nodes.get(uuid);
    if (!node) continue;
    const path = pathToRoot(tree, deepest(uuid));
    out.push({
      leafUuid: deepest(uuid),
      active: false,
      length: path.length,
      /* the fork it left the live conversation at */
      divergesAt: node.parentUuid,
      uuids: path.map(n => n.uuid)
    });
  }
  return out.sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || b.length - a.length);
}

module.exports = { buildTree, activeBranch, pathToRoot, branches, branchPoints,
                   isChainRecord, belongsToTurn, classifyForks, retainedNodes };
