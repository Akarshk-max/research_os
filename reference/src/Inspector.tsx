import React, { useCallback, useMemo, useState } from "react";
import type { GraphNode, GraphEdge, Project, StructuredContext } from "./types";
import { NODE_META, REL_META } from "./types";
import { DraftInput, DraftTextarea } from "./DraftField";

/* Node detail panel (§25). Also where local context is edited — the same
   structured object the AI context engine will read in Phase 2, so what you
   type here is literally what the model will be given. */

interface Props {
  node: GraphNode;
  nodes: GraphNode[];
  edges: GraphEdge[];
  project: Project | null;
  onClose(): void;
  onPatch(p: Partial<GraphNode> & { id: string }): void;
  onFocus(id: string): void;
  onUnlink(edgeId: string): void;
  onProjectPatch(ctx: StructuredContext): void;
}

/* Which context fields make sense per node type. Data, not branching code, so
   a new node type needs no changes here. */
const CONTEXT_FIELDS: Record<string, string[]> = {
  chat:       ["purpose", "currentQuestion", "findings", "decisions", "openQuestions", "nextAction"],
  hypothesis: ["statement", "reasoning", "evidenceFor", "evidenceAgainst", "nextAction"],
  experiment: ["setup", "metric", "result", "conclusion"],
  paper:      ["researchQuestion", "method", "dataset", "results", "limitations", "myNotes"],
  file:       ["path", "why", "recentChange"],
  finding:    ["statement", "evidence", "implication"],
  note:       ["idea", "reason"],
  diagram:    ["describes", "source"],
  task:       ["what", "why", "done"]
};

const label = (k: string) => k.replace(/([A-Z])/g, " $1").replace(/^./, c => c.toUpperCase());

export default function Inspector(p: Props){
  const [tab, setTab] = useState<"context"|"links"|"project">("context");
  const meta = NODE_META[p.node.type];
  const fields = CONTEXT_FIELDS[p.node.type] ?? ["notes"];

  const byId = useMemo(() => {
    const m = new Map(p.nodes.map(n => [n.id, n])); return m;
  }, [p.nodes]);

  const links = useMemo(() => p.edges
    .filter(e => e.sourceId === p.node.id || e.targetId === p.node.id)
    .map(e => {
      const out = e.sourceId === p.node.id;
      return { edge: e, dir: out ? "→" : "←", other: byId.get(out ? e.targetId : e.sourceId) };
    })
    .filter(l => l.other), [p.edges, p.node.id, byId]);

  /* Reads p.node.context at commit time, not at render time, so a debounced
     write never resurrects a stale copy of the other fields. */
  const nodeRef = React.useRef(p.node);
  nodeRef.current = p.node;

  const setField = useCallback((key: string, value: string) => {
    p.onPatch({
      id: nodeRef.current.id,
      context: {
        ...nodeRef.current.context,
        [key]: { value, updatedAt: Date.now(), updatedBy: "user" }
      }
    });
  }, [p.onPatch]);

  return (
    <aside className="inspector">
      <header>
        <span className="g" style={{ color: meta?.hue }}>{meta?.glyph}</span>
        <DraftInput key={p.node.id + ":title"} className="title" value={p.node.title}
                    placeholder={`Untitled ${meta?.label.toLowerCase()}`}
                    onCommit={v => p.onPatch({ id: p.node.id, title: v })} />
        <button title={p.node.pinned ? "Unpin from AI context" : "Pin into AI context"}
                className={p.node.pinned ? "pinned" : ""}
                onClick={() => p.onPatch({ id: p.node.id, pinned: !p.node.pinned })}>◆</button>
        <button onClick={p.onClose}>×</button>
      </header>

      <nav className="tabs">
        <button className={tab==="context"?"on":""} onClick={()=>setTab("context")}>Context</button>
        <button className={tab==="links"?"on":""}   onClick={()=>setTab("links")}>Links · {links.length}</button>
        <button className={tab==="project"?"on":""} onClick={()=>setTab("project")}>Project</button>
      </nav>

      {tab === "context" && (
        <div className="pane">
          {p.node.type === "hypothesis" && (
            <div className="statusrow">
              {["open","supported","rejected"].map(s => (
                <button key={s} className={p.node.status===s?"on":""}
                        onClick={() => p.onPatch({ id: p.node.id, status: s })}>{s}</button>
              ))}
            </div>
          )}
          {fields.map(k => (
            <label key={k} className="field">
              <span>{label(k)}</span>
              <DraftTextarea key={p.node.id + ":" + k}
                             rows={k === "purpose" || k === "statement" ? 3 : 2}
                             value={p.node.context?.[k]?.value ?? ""}
                             onCommit={v => setField(k, v)} />
            </label>
          ))}
          <p className="hint">
            This is the node's local context. In Phase 2 it is what the AI receives
            for this node — alongside project context and linked neighbours.
          </p>
        </div>
      )}

      {tab === "links" && (
        <div className="pane">
          {!links.length && <p className="hint">No links yet. Use ⤳ on the node, then click a target.</p>}
          {links.map(({ edge, dir, other }) => (
            <div key={edge.id} className="link">
              <span className="rel">{dir} {REL_META[edge.rel]?.label ?? edge.rel}</span>
              <button className="other" onClick={() => p.onFocus(other!.id)}>
                <span style={{ color: NODE_META[other!.type]?.hue }}>{NODE_META[other!.type]?.glyph}</span>
                {other!.title || NODE_META[other!.type]?.label}
              </button>
              {edge.metadata?.reason && <div className="why">{edge.metadata.reason}</div>}
              <button className="cut" title="Remove link" onClick={() => p.onUnlink(edge.id)}>×</button>
            </div>
          ))}
        </div>
      )}

      {tab === "project" && p.project && (
        <div className="pane">
          <p className="hint">
            Project context is inherited by every node in this project. Edit it once here
            instead of re-explaining the project in each chat.
          </p>
          {["objective","researchQuestion","currentApproach","establishedFindings",
            "activeHypotheses","openQuestions","nextSteps"].map(k => (
            <label key={k} className="field">
              <span>{label(k)}</span>
              <DraftTextarea key={p.project!.id + ":" + k} rows={2}
                             value={p.project!.context?.[k]?.value ?? ""}
                             onCommit={v => p.onProjectPatch({
                               ...p.project!.context,
                               [k]: { value: v, updatedAt: Date.now(), updatedBy: "user" }
                             })} />
            </label>
          ))}
        </div>
      )}
    </aside>
  );
}
