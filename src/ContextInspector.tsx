import React, { useState } from "react";
import type { ContextPackage } from "./types";
import { NODE_META } from "./types";

/* "What exactly is the AI seeing?"
 *
 * This renders the same object the provider receives — not a description of
 * it. The exclusions are shown as prominently as the inclusions, because the
 * trustworthy claim is not "here is some context" but "this, and nothing
 * else, left your machine".
 */

export default function ContextInspector({ pkg, onClose }: { pkg: ContextPackage; onClose(): void }){
  const [open, setOpen] = useState<string | null>(null);
  const toggle = (k: string) => setOpen(o => (o === k ? null : k));

  const Row = ({ id, included, label, count, children }: {
    id: string; included: boolean; label: string; count?: number; children?: React.ReactNode;
  }) => (
    <div className={"cxrow" + (included ? "" : " off")}>
      <button className="head" onClick={() => children && toggle(id)}>
        <span className="tick">{included ? "✓" : "✗"}</span>
        <span className="lbl">{label}</span>
        {count !== undefined && <span className="cnt">{count}</span>}
        {children && <span className="chev">{open === id ? "▾" : "▸"}</span>}
      </button>
      {open === id && children && <div className="detail">{children}</div>}
    </div>
  );

  const Fields = ({ fields }: { fields: { key: string; value: string; source: string }[] }) => (
    <>
      {fields.map(f => (
        <div key={f.key} className="fld">
          <div className="k">{f.key}</div>
          <div className="v">{f.value}</div>
          <div className="src">{f.source}</div>
        </div>
      ))}
      {!fields.length && <div className="none">empty</div>}
    </>
  );

  return (
    <div className="cxpanel">
      <header>
        <span>Context sent to the model</span>
        <button onClick={onClose}>×</button>
      </header>

      <div className="cxlist">
        <Row id="proj" included={!!pkg.project && pkg.projectContext.length > 0}
             label={`Project context — ${pkg.project?.name ?? "none"}`}
             count={pkg.projectContext.length}>
          <Fields fields={pkg.projectContext} />
          <div className="src">{pkg.project?.source}</div>
        </Row>

        <Row id="chat" included={pkg.chatContext.length > 0}
             label="Chat context" count={pkg.chatContext.length}>
          <Fields fields={pkg.chatContext} />
          <div className="src">{pkg.chat.source}</div>
        </Row>

        <Row id="pin" included={pkg.pinnedNodes.length > 0}
             label="Pinned nodes" count={pkg.pinnedNodes.length}>
          {pkg.pinnedNodes.map(n => (
            <div key={n.id} className="nd">
              <span style={{ color: NODE_META[n.type]?.hue }}>{NODE_META[n.type]?.glyph}</span>
              <b>{n.title}</b> <span className="src">{n.source}</span>
              <Fields fields={n.context} />
            </div>
          ))}
          {!pkg.pinnedNodes.length && <div className="none">nothing pinned</div>}
        </Row>

        <Row id="conn" included={pkg.connectedNodes.length > 0}
             label="Connected nodes (1 hop)" count={pkg.connectedNodes.length}>
          {pkg.connectedNodes.map(n => (
            <div key={n.id} className="nd">
              <span style={{ color: NODE_META[n.type]?.hue }}>{NODE_META[n.type]?.glyph}</span>
              <b>{n.title}</b>
              <span className="rel">
                {n.relation?.direction === "out" ? "→" : "←"} {n.relation?.rel}
              </span>
              <span className="src">{n.source}</span>
              {n.relation?.reason && <div className="why">why: {n.relation.reason}</div>}
              <Fields fields={n.context} />
            </div>
          ))}
          {!pkg.connectedNodes.length && <div className="none">no linked nodes</div>}
        </Row>

        <Row id="msg" included={pkg.recentMessages.length > 0}
             label="Recent conversation" count={pkg.recentMessages.length}>
          {pkg.recentMessages.map(m => (
            <div key={m.source} className="fld">
              <div className="k">{m.role}</div>
              <div className="v">{m.content.slice(0, 240)}{m.content.length > 240 ? "…" : ""}</div>
              <div className="src">{m.source}</div>
            </div>
          ))}
        </Row>

        <div className="cxsep">Deliberately excluded</div>
        {pkg.excluded.map((x, i) => (
          <Row key={i} id={"ex" + i} included={false} label={x.reason} count={x.count}>
            <div className="none">{x.detail}</div>
          </Row>
        ))}
      </div>

      <footer>
        Built {new Date(pkg.builtAt).toLocaleTimeString()} · rebuilt per request, never stored as chat context
      </footer>
    </div>
  );
}
