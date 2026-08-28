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

/* Every node with more than one child: the points at which the conversation
   forked. */
function branchPoints(tree){
  const out = [];
  for (const node of tree.nodes.values())
    if (node.children.length > 1)
      out.push({ uuid: node.uuid, type: node.type,
                 childUuids: node.children.map(c => c.uuid) });
  return out.sort((a, b) => tree.nodes.get(a.uuid).index - tree.nodes.get(b.uuid).index);
}

/* One entry per leaf. Abandoned branches are kept: they are real history, and
   throwing them away would make the tree unreconstructable. */
function branches(tree){
  const leaves = [...tree.nodes.values()].filter(n => n.children.length === 0);
  const activeUuids = new Set(activeBranch(tree).map(n => n.uuid));

  return leaves.map(leaf => {
    const path = pathToRoot(tree, leaf.uuid);
    const active = leaf.uuid === tree.activeLeafUuid;
    /* Where this branch left the live path — the last node it shares with it. */
    let divergesAt = null;
    if (!active)
      for (const node of path){
        if (activeUuids.has(node.uuid)) divergesAt = node.uuid;
        else break;
      }
    return {
      leafUuid: leaf.uuid,
      active,
      length: path.length,
      divergesAt,
      uuids: path.map(n => n.uuid)
    };
  }).sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || b.length - a.length);
}

module.exports = { buildTree, activeBranch, pathToRoot, branches, branchPoints, isChainRecord };
