import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GraphNode, GraphEdge, RelType } from "./types";
import { NODE_META, REL_META } from "./types";

export interface Camera { x: number; y: number; z: number }

interface Props {
  nodes: GraphNode[];
  edges: GraphEdge[];
  cam: Camera;
  setCam: (c: Camera) => void;
  selected: Set<string>;
  setSelected: (s: Set<string>) => void;
  onMove: (id: string, x: number, y: number, commit: boolean) => void;
  onOpen: (id: string) => void;
  onConnect: (sourceId: string, targetId: string) => void;
  onContextMenu: (worldX: number, worldY: number, clientX: number, clientY: number) => void;
  linking: string | null;
  setLinking: (id: string | null) => void;
}

const GRID = 24;

/* One card, memoised.
 *
 * Measured reason: panning, dragging and zooming all re-render Canvas, and
 * before this every visible card was rebuilt each time. Zooming out mounts
 * progressively more cards (30 → 240 on the 1000-node fixture), so wheel
 * events were costing 12–37ms each and dropping frames. A card only depends on
 * its own node object, whether it is selected, and whether it is the link
 * source — so those are the only things that should make it re-render.
 *
 * `node` identity is stable across unrelated updates because App's setNodes
 * only replaces the object it actually changed. */
interface CardProps {
  n: GraphNode;
  sel: boolean;
  isLinkSource: boolean;
  onDragStart: (e: React.PointerEvent, n: GraphNode) => void;
  onOpenNode: (id: string) => void;
  onLink: (id: string) => void;
}

const NodeCard = React.memo(function NodeCard({ n, sel, isLinkSource, onDragStart, onOpenNode, onLink }: CardProps){
  const meta = NODE_META[n.type] ?? { label: n.type, glyph: "•", hue: "var(--dim)" };
  return (
    <div
      className={"node" + (sel ? " sel" : "") + (isLinkSource ? " linking" : "")}
      style={{ left: n.x, top: n.y, width: n.w, height: n.collapsed ? 34 : n.h,
               ["--accentNode" as any]: meta.hue }}
      onPointerDown={(e) => onDragStart(e, n)}
      onDoubleClick={(e) => { e.stopPropagation(); onOpenNode(n.id); }}
    >
      <header>
        <span className="glyph">{meta.glyph}</span>
        <span className="ttl">{n.title || meta.label}</span>
        {n.pinned && <span className="pin" title="Pinned into AI context">◆</span>}
        <button className="lk" title="Draw a link from this node"
                onClick={(e) => { e.stopPropagation(); onLink(n.id); }}>
          ⤳
        </button>
      </header>
      {!n.collapsed && (
        <div className="body">
          <div className="kind">{meta.label}{n.status ? ` · ${n.status}` : ""}</div>
          {typeof n.body?.summary === "string" && (
            <p className="sum">{n.body.summary as string}</p>
          )}
        </div>
      )}
    </div>
  );
});

/* Edge geometry: horizontal-biased cubic between node edges. */
function edgePath(a: GraphNode, b: GraphNode){
  const ax = a.x + a.w, ay = a.y + a.h / 2;
  const bx = b.x,       by = b.y + b.h / 2;
  const flip = bx < ax;
  const sx = flip ? a.x : ax, tx = flip ? b.x + b.w : bx;
  const d = Math.max(40, Math.abs(tx - sx) * 0.4);
  return `M ${sx} ${ay} C ${sx + (flip ? -d : d)} ${ay}, ${tx + (flip ? d : -d)} ${by}, ${tx} ${by}`;
}

const EdgeWire = React.memo(function EdgeWire(
  { a, b, rel, hot, showLabel }: { a: GraphNode; b: GraphNode; rel: RelType; hot: boolean; showLabel: boolean }
){
  const meta = REL_META[rel] ?? { label: rel };
  const mx = (a.x + a.w / 2 + b.x + b.w / 2) / 2;
  const my = (a.y + a.h / 2 + b.y + b.h / 2) / 2;
  return (
    <g className={"wire" + (hot ? " hot" : "")}>
      <path d={edgePath(a, b)} markerEnd="url(#arrow)"
            strokeDasharray={(meta as any).dashed ? "5 5" : undefined} />
      {showLabel && <text x={mx} y={my - 5} textAnchor="middle">{meta.label}</text>}
    </g>
  );
});

export default function Canvas(p: Props){
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<null | { x0:number; y0:number; x1:number; y1:number }>(null);
  const [ghost, setGhost] = useState<null | { x:number; y:number }>(null);
  const [size, setSize] = useState({ w: 1200, h: 800 });

  React.useEffect(() => {
    const el = ref.current; if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const toWorld = useCallback((cx: number, cy: number) => {
    const r = ref.current!.getBoundingClientRect();
    return { x: (cx - r.left - p.cam.x) / p.cam.z, y: (cy - r.top - p.cam.y) / p.cam.z };
  }, [p.cam]);

  /* Current props and derived state, read at event time. Handlers below use
     this so they can keep a stable identity, which is what lets the memoised
     cards actually skip work. Assigned once per render, further down. */
  const live = useRef<{ p: Props; nodeById: Map<string, GraphNode> }>({ p, nodeById: new Map() });

  /* Viewport culling. A research project is expected to reach 1000+ nodes, and
     mounting all of them is what makes a canvas die. We render only what
     intersects the visible rect plus a margin, so cost tracks screen area
     rather than graph size. */
  const view = useMemo(() => {
    const m = 400;
    return {
      x0: (-p.cam.x - m) / p.cam.z,
      y0: (-p.cam.y - m) / p.cam.z,
      x1: (-p.cam.x + size.w + m) / p.cam.z,
      y1: (-p.cam.y + size.h + m) / p.cam.z
    };
  }, [p.cam, size]);

  const visibleNodes = useMemo(
    () => p.nodes.filter(n => n.x + n.w >= view.x0 && n.x <= view.x1 &&
                              n.y + n.h >= view.y0 && n.y <= view.y1),
    [p.nodes, view]);

  const nodeById = useMemo(() => {
    const m = new Map<string, GraphNode>();
    for (const n of p.nodes) m.set(n.id, n);
    return m;
  }, [p.nodes]);

  // An edge is drawn if either endpoint is on screen — a link running off the
  // side of the viewport should still be visible as a stub.
  const visibleEdges = useMemo(() => p.edges.filter(e => {
    const a = nodeById.get(e.sourceId), b = nodeById.get(e.targetId);
    if (!a || !b) return false;
    const on = (n: GraphNode) => n.x + n.w >= view.x0 && n.x <= view.x1 &&
                                 n.y + n.h >= view.y0 && n.y <= view.y1;
    return on(a) || on(b);
  }), [p.edges, nodeById, view]);

  /* ------------------------------------------------------------- panning */
  const onBackgroundDown = (e: React.PointerEvent) => {
    if (e.button === 2) return;
    if ((e.target as HTMLElement).closest(".node")) return;
    const additive = e.shiftKey;

    if (p.linking){ p.setLinking(null); return; }

    // Shift-drag boxes a selection; plain drag pans.
    if (additive){
      const s = toWorld(e.clientX, e.clientY);
      setBox({ x0: s.x, y0: s.y, x1: s.x, y1: s.y });
      const move = (ev: PointerEvent) => {
        const w = toWorld(ev.clientX, ev.clientY);
        setBox(b => b && ({ ...b, x1: w.x, y1: w.y }));
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        setBox(b => {
          if (b){
            const [lx, hx] = [Math.min(b.x0,b.x1), Math.max(b.x0,b.x1)];
            const [ly, hy] = [Math.min(b.y0,b.y1), Math.max(b.y0,b.y1)];
            const hit = p.nodes.filter(n => n.x + n.w >= lx && n.x <= hx &&
                                            n.y + n.h >= ly && n.y <= hy);
            p.setSelected(new Set(hit.map(n => n.id)));
          }
          return null;
        });
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      return;
    }

    p.setSelected(new Set());
    const sx = e.clientX, sy = e.clientY, ox = p.cam.x, oy = p.cam.y;
    const move = (ev: PointerEvent) =>
      p.setCam({ ...p.cam, x: ox + (ev.clientX - sx), y: oy + (ev.clientY - sy) });
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  /* Wheel events arrive faster than the display refreshes — a trackpad or a
     fast wheel can fire several per frame, and each one used to force its own
     render and full-canvas repaint. Measured at 40 wheel events: p95 frame
     55.5ms, 12 of 40 frames janky. Accumulate the zoom and apply it once per
     animation frame; the visual result is identical because only the last
     value of a frame is ever painted. */
  const wheelRaf = useRef<number | null>(null);
  const wheelAcc = useRef<{ factor: number; mx: number; my: number } | null>(null);

  const onWheel = useCallback((e: React.WheelEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const step = e.deltaY < 0 ? 1.12 : 1 / 1.12;

    const acc = wheelAcc.current;
    wheelAcc.current = acc ? { factor: acc.factor * step, mx, my } : { factor: step, mx, my };

    if (wheelRaf.current !== null) return;
    wheelRaf.current = requestAnimationFrame(() => {
      wheelRaf.current = null;
      const a = wheelAcc.current;
      wheelAcc.current = null;
      if (!a) return;
      const cam = live.current.p.cam;
      const next = Math.min(2.5, Math.max(0.1, cam.z * a.factor));
      live.current.p.setCam({
        x: a.mx - (a.mx - cam.x) * (next / cam.z),
        y: a.my - (a.my - cam.y) * (next / cam.z),
        z: next
      });
    });
  }, []);

  useEffect(() => () => { if (wheelRaf.current !== null) cancelAnimationFrame(wheelRaf.current); }, []);

  /* --------------------------------------------------------- node drag */
  live.current = { p, nodeById };

  const dragNode = useCallback((e: React.PointerEvent, n: GraphNode) => {
    const { p, nodeById } = live.current;
    if (e.button !== 0) return;
    /* A click on a control inside the card is not a drag, and neither is a
       click on a field — dragging must never begin on something the user is
       trying to type into. */
    const t = e.target as HTMLElement;
    if (t.closest("button, input, textarea, select, [contenteditable='true']")) return;
    e.stopPropagation();

    if (p.linking){
      if (p.linking !== n.id) p.onConnect(p.linking, n.id);
      p.setLinking(null);
      return;
    }

    const group = p.selected.has(n.id) ? [...p.selected] : [n.id];
    if (!p.selected.has(n.id)) p.setSelected(new Set([n.id]));

    const start = new Map(group.map(id => {
      const g = nodeById.get(id)!;
      return [id, { x: g.x, y: g.y }];
    }));
    const sx = e.clientX, sy = e.clientY;
    const z = p.cam.z;                    // zoom cannot change mid-drag
    let moved = false;

    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - sx) / z;
      const dy = (ev.clientY - sy) / z;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) moved = true;
      for (const id of group){
        const s = start.get(id)!;
        live.current.p.onMove(id, Math.round(s.x + dx), Math.round(s.y + dy), false);
      }
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (!moved) return;
      // One committed write per drag, not one per frame (§47)
      const dx = (ev.clientX - sx) / z, dy = (ev.clientY - sy) / z;
      for (const id of group){
        const s = start.get(id)!;
        live.current.p.onMove(id, Math.round(s.x + dx), Math.round(s.y + dy), true);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }, []);

  const openNode = useCallback((id: string) => live.current.p.onOpen(id), []);
  const toggleLink = useCallback((id: string) => {
    const { p } = live.current;
    p.setLinking(p.linking === id ? null : id);
  }, []);

  return (
    <div
      ref={ref}
      className="canvas"
      onPointerDown={onBackgroundDown}
      onWheel={onWheel}
      onPointerMove={(e) => { if (p.linking) setGhost(toWorld(e.clientX, e.clientY)); }}
      onContextMenu={(e) => {
        e.preventDefault();
        const w = toWorld(e.clientX, e.clientY);
        p.onContextMenu(w.x, w.y, e.clientX, e.clientY);
      }}
      style={{
        backgroundSize: `${GRID * p.cam.z}px ${GRID * p.cam.z}px`,
        backgroundPosition: `${p.cam.x}px ${p.cam.y}px`
      }}
    >
      <svg className="wires" width="100%" height="100%">
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5"
                  markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--wire)" />
          </marker>
        </defs>
        <g transform={`translate(${p.cam.x} ${p.cam.y}) scale(${p.cam.z})`}>
          {visibleEdges.map(e => (
            <EdgeWire key={e.id}
                      a={nodeById.get(e.sourceId)!} b={nodeById.get(e.targetId)!}
                      rel={e.rel}
                      hot={p.selected.has(e.sourceId) || p.selected.has(e.targetId)}
                      showLabel={p.cam.z > 0.55} />
          ))}
          {p.linking && ghost && nodeById.get(p.linking) && (() => {
            const a = nodeById.get(p.linking)!;
            return <path className="wire ghost"
                         d={`M ${a.x + a.w} ${a.y + a.h/2} L ${ghost.x} ${ghost.y}`} />;
          })()}
        </g>
      </svg>

      <div className="world" style={{ transform: `translate(${p.cam.x}px, ${p.cam.y}px) scale(${p.cam.z})` }}>
        {visibleNodes.map(n => (
          <NodeCard key={n.id} n={n}
                    sel={p.selected.has(n.id)}
                    isLinkSource={p.linking === n.id}
                    onDragStart={dragNode}
                    onOpenNode={openNode}
                    onLink={toggleLink} />
        ))}
      </div>

      {box && (
        <div className="marquee" style={{
          left: Math.min(box.x0, box.x1) * p.cam.z + p.cam.x,
          top:  Math.min(box.y0, box.y1) * p.cam.z + p.cam.y,
          width:  Math.abs(box.x1 - box.x0) * p.cam.z,
          height: Math.abs(box.y1 - box.y0) * p.cam.z
        }} />
      )}

      <div className="cull-badge">
        {visibleNodes.length} / {p.nodes.length} nodes drawn
      </div>
    </div>
  );
}
