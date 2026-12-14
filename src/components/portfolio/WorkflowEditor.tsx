import { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { clamp, cx, ease, useReducedMotion } from './motion';

/* ---------------------------------------------------------------- types */

type NodeType = 'trigger' | 'branch' | 'action' | 'delay' | 'end';
type Port = 'out' | 'a' | 'b';
type Config = Record<string, string | number>;

interface FlowNode {
  id: string;
  type: NodeType;
  x: number;
  y: number;
  title: string;
  config: Config;
  born?: boolean;
}
interface FlowEdge { id: string; from: string; to: string; port: Port }
interface Vec { x: number; y: number }
interface Viewport { x: number; y: number; k: number }
interface Tween { fx: number; fy: number; start: number; dur: number }
interface Lag { x: number; y: number; vx: number; vy: number }

type Drag =
  | { kind: 'pan'; sx: number; sy: number; vx: number; vy: number; moved: boolean }
  | { kind: 'node'; id: string; sx: number; sy: number; offX: number; offY: number; moved: boolean }
  | { kind: 'wire'; from: string; port: Port; sx: number; sy: number; x: number; y: number; snap: string | null; moved: boolean }
  | { kind: 'palette'; type: NodeType; sx: number; sy: number; cx: number; cy: number; over: boolean; drop: Vec; moved: boolean };

interface Picker { from: string; port: Port; x: number; y: number }
interface Reject { id: number; a: Vec; b: Vec }
interface ActionResult { id: string; title: string; channel: string; sent: number; rate: number; conv: number }
interface RunResult { entered: number; sent: number; conv: number; rate: number; hasEnd: boolean; actions: ActionResult[]; skipped: string[] }
interface RunPlan {
  start: number;
  total: number;
  nodeT: Record<string, number>;
  edgeT: Record<string, [number, number]>;
  edgeLabel: Record<string, string>;
  result: RunResult;
}

/* ------------------------------------------------------------ constants */

const GRID = 20;
const NW = 224;
const NH = 88;
const STEP = 720;
const PANEL_W = 340;
const TYPE_ORDER: NodeType[] = ['trigger', 'branch', 'action', 'delay', 'end'];
/** A delay step where two or more paths join is drawn as a merge. */
const MERGE_ICON = 'M4 2.5v2c0 2 4 3 4 5.5v3.5M12 2.5v2c0 2-4 3-4 5.5';

const META: Record<NodeType, { label: string; hint: string; icon: string }> = {
  trigger: { label: 'Trigger', hint: 'Who enters the flow', icon: 'M8 7.5a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM2.75 14c0-2.9 2.35-4.5 5.25-4.5s5.25 1.6 5.25 4.5' },
  branch: { label: 'Branch', hint: 'Split traffic A/B', icon: 'M8 2v4.5M8 6.5 4 11v3M8 6.5l4 4.5v3' },
  action: { label: 'Action', hint: 'Send a push or email', icon: 'M2.5 7.6 13.5 2.5 9.6 13.5 7.7 8.6Z' },
  delay: { label: 'Delay', hint: 'Wait, then continue', icon: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM8 5v3.2l2 1.3' },
  end: { label: 'End', hint: 'Measure conversion', icon: 'M4 14V2.5M4 3h8l-1.8 2.8L12 8.6H4' },
};

const SEGMENTS: [string, string][] = [
  ['new', 'New sign-ups · last 7 days'],
  ['cart', 'Cart abandoners'],
  ['lapsed', 'Lapsed · 30+ days inactive'],
  ['all', 'All opted-in users'],
];
const REGIONS: [string, string][] = [['any', 'Any region'], ['na', 'North America'], ['eu', 'Europe'], ['apac', 'Asia Pacific']];
const TIMINGS: [string, string][] = [['now', 'Immediately'], ['9am', '9:00 in each user’s time zone'], ['best', 'Best time per user']];
const TIMING_SHORT: Record<string, string> = { now: 'Immediately', '9am': '9:00 local', best: 'Best time' };
const GOALS: [string, string][] = [['purchase', 'Completed purchase'], ['upgrade', 'Plan upgrade'], ['open', 'App open']];
const WINDOWS: [string, string][] = [['1', '1 day'], ['3', '3 days'], ['7', '7 days'], ['14', '14 days']];

/* Mock simulation inputs — illustrative only. */
const AUDIENCE: Record<string, number> = { new: 12000, cart: 18000, lapsed: 26000, all: 40000 };
const RATE: Record<string, number> = { push: 0.046, email: 0.031 };

const labelOf = (list: [string, string][], value: string | number) => list.find(([key]) => key === String(value))?.[1] ?? '';
const snapTo = (v: number) => Math.round(v / GRID) * GRID;
const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
let uid = 100;
const nextId = (prefix: string) => `${prefix}${(uid += 1)}`;

function defaults(type: NodeType): Pick<FlowNode, 'title' | 'config'> {
  switch (type) {
    case 'trigger': return { title: 'Audience', config: { segment: '', region: 'any', consent: 'yes' } };
    case 'branch': return { title: 'A/B Split', config: { split: 50 } };
    case 'action': return { title: 'Message', config: { channel: 'push', message: '', timing: 'now' } };
    case 'delay': return { title: 'Wait', config: { amount: 1, unit: 'days' } };
    case 'end': return { title: 'Conversion', config: { goal: '', window: 7 } };
  }
}

const presetNodes = (): FlowNode[] => [
  { id: 'audience', type: 'trigger', x: 380, y: 40, title: 'Audience', config: { segment: 'cart', region: 'any', consent: 'yes' } },
  { id: 'split', type: 'branch', x: 380, y: 176, title: 'A/B Split', config: { split: 50 } },
  { id: 'push', type: 'action', x: 240, y: 312, title: 'Push Notification', config: { channel: 'push', message: 'Still deciding? Your cart is saved for you.', timing: 'best' } },
  { id: 'email', type: 'action', x: 520, y: 312, title: 'Email', config: { channel: 'email', message: 'A few things you left behind', timing: '9am' } },
  { id: 'merge', type: 'delay', x: 380, y: 448, title: 'Merge', config: { amount: 2, unit: 'days' } },
  { id: 'conversion', type: 'end', x: 380, y: 584, title: 'Conversion', config: { goal: 'purchase', window: 7 } },
];
const presetEdges = (): FlowEdge[] => [
  { id: 'e1', from: 'audience', to: 'split', port: 'out' },
  { id: 'e2', from: 'split', to: 'push', port: 'a' },
  { id: 'e3', from: 'split', to: 'email', port: 'b' },
  { id: 'e4', from: 'push', to: 'merge', port: 'out' },
  { id: 'e5', from: 'email', to: 'merge', port: 'out' },
  { id: 'e6', from: 'merge', to: 'conversion', port: 'out' },
];

function isConfigured(n: FlowNode) {
  if (n.type === 'trigger') return Boolean(n.config.segment);
  if (n.type === 'action') return String(n.config.message).trim().length > 0;
  if (n.type === 'end') return Boolean(n.config.goal);
  return true;
}

function summaryOf(n: FlowNode) {
  const c = n.config;
  switch (n.type) {
    case 'trigger':
      return c.segment ? `${labelOf(SEGMENTS, c.segment).split(' · ')[0]}${c.region !== 'any' ? ` · ${labelOf(REGIONS, c.region)}` : ''}` : 'Choose an audience';
    case 'branch':
      return `A ${c.split}% · B ${100 - Number(c.split)}%`;
    case 'action':
      return String(c.message).trim() ? `${c.channel === 'email' ? 'Email' : 'Push'} · ${TIMING_SHORT[String(c.timing)]}` : 'Write a message';
    case 'delay': {
      const unit = Number(c.amount) === 1 ? String(c.unit).replace(/s$/, '') : String(c.unit);
      return `Wait ${c.amount} ${unit}`;
    }
    case 'end':
      return c.goal ? `${labelOf(GOALS, c.goal)} · ${c.window}-day window` : 'Set a conversion goal';
  }
}

const outPorts = (type: NodeType): Port[] => (type === 'end' ? [] : type === 'branch' ? ['a', 'b'] : ['out']);
const portRatio = (port: Port) => (port === 'a' ? 0.28 : port === 'b' ? 0.72 : 0.5);
const portPoint = (p: Vec, port: Port): Vec => ({ x: p.x + NW * portRatio(port), y: p.y + NH });
const inPoint = (p: Vec): Vec => ({ x: p.x + NW / 2, y: p.y });

function edgePath(a: Vec, b: Vec) {
  const dy = Math.max(40, Math.abs(b.y - a.y) * 0.5 + (b.y < a.y + 20 ? 70 : 0));
  return `M${a.x} ${a.y} C${a.x} ${a.y + dy} ${b.x} ${b.y - dy} ${b.x} ${b.y}`;
}

function reaches(start: string, target: string, edges: FlowEdge[]) {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    edges.forEach((e) => e.from === id && stack.push(e.to));
  }
  return false;
}

function topoOrder(ids: string[], edges: FlowEdge[]) {
  const indeg = new Map(ids.map((id) => [id, 0]));
  edges.forEach((e) => indeg.has(e.to) && indeg.has(e.from) && indeg.set(e.to, indeg.get(e.to)! + 1));
  const queue = ids.filter((id) => indeg.get(id) === 0);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    edges.forEach((e) => {
      if (e.from !== id || !indeg.has(e.to)) return;
      indeg.set(e.to, indeg.get(e.to)! - 1);
      if (indeg.get(e.to) === 0) queue.push(e.to);
    });
  }
  return order;
}

/** Steps that a Trigger can reach. Anything else is "not connected" and is skipped by Run. */
function reachableFromTriggers(nodes: FlowNode[], edges: FlowEdge[]) {
  const reach = new Set<string>();
  const stack = nodes.filter((n) => n.type === 'trigger').map((n) => n.id);
  while (stack.length) {
    const id = stack.pop()!;
    if (reach.has(id)) continue;
    reach.add(id);
    edges.forEach((e) => e.from === id && stack.push(e.to));
  }
  return reach;
}

function computePlan(nodes: FlowNode[], edges: FlowEdge[]): Omit<RunPlan, 'start'> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const roots = nodes.filter((n) => n.type === 'trigger').map((n) => n.id);
  const reach = reachableFromTriggers(nodes, edges);
  const sub = edges.filter((e) => reach.has(e.from) && reach.has(e.to));
  const order = topoOrder([...reach], sub);
  const depth: Record<string, number> = {};
  const vol: Record<string, number> = {};
  order.forEach((id) => { depth[id] = depth[id] ?? 0; vol[id] = vol[id] ?? 0; });
  roots.forEach((id) => {
    const c = byId.get(id)!.config;
    vol[id] = (AUDIENCE[String(c.segment)] ?? 0) * (c.region === 'any' ? 1 : 0.35);
  });
  const edgeLabel: Record<string, string> = {};
  for (const id of order) {
    const n = byId.get(id)!;
    const outs = sub.filter((e) => e.from === id);
    outs.forEach((e) => {
      let share = 1 / outs.length;
      if (n.type === 'branch') {
        const pct = e.port === 'a' ? Number(n.config.split) : 100 - Number(n.config.split);
        share = pct / 100 / outs.filter((o) => o.port === e.port).length;
        edgeLabel[e.id] = `${e.port.toUpperCase()} · ${pct}%`;
      }
      vol[e.to] += vol[id] * share;
      depth[e.to] = Math.max(depth[e.to], depth[id] + 1);
    });
  }
  const nodeT: Record<string, number> = {};
  order.forEach((id) => { nodeT[id] = depth[id] * STEP; });
  const edgeT: Record<string, [number, number]> = {};
  sub.forEach((e) => { edgeT[e.id] = [nodeT[e.from] + 200, nodeT[e.to]]; });
  const maxT = Math.max(0, ...Object.values(nodeT));

  const reachesEnd = (id: string) => {
    const seen = new Set<string>();
    const s = [id];
    while (s.length) {
      const cur = s.pop()!;
      if (byId.get(cur)?.type === 'end') return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      sub.forEach((e) => e.from === cur && s.push(e.to));
    }
    return false;
  };
  const actions: ActionResult[] = order
    .filter((id) => byId.get(id)!.type === 'action')
    .map((id) => {
      const n = byId.get(id)!;
      const channel = String(n.config.channel);
      const rate = RATE[channel] ?? 0.03;
      const sent = vol[id];
      return { id, title: n.title, channel, sent, rate, conv: reachesEnd(id) ? sent * rate : 0 };
    });
  const entered = roots.reduce((sum, id) => sum + vol[id], 0);
  const conv = actions.reduce((sum, a) => sum + a.conv, 0);
  return {
    total: maxT + 900,
    nodeT,
    edgeT,
    edgeLabel,
    result: {
      entered,
      sent: actions.reduce((sum, a) => sum + a.sent, 0),
      conv,
      rate: entered ? conv / entered : 0,
      hasEnd: order.some((id) => byId.get(id)!.type === 'end'),
      skipped: nodes.filter((n) => !reach.has(n.id)).map((n) => n.title || 'Untitled step'),
      actions,
    },
  };
}

/** Longest-path layering, then children centred under their parents. */
function tidyPositions(nodes: FlowNode[], edges: FlowEdge[]) {
  const ids = nodes.map((n) => n.id);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map<string, FlowEdge[]>(ids.map((id) => [id, []]));
  edges.forEach((e) => incoming.get(e.to)?.push(e));
  const order = topoOrder(ids, edges);
  const depth = new Map<string, number>();
  order.forEach((id) => {
    const ins = incoming.get(id)!;
    depth.set(id, ins.length ? Math.max(...ins.map((e) => (depth.get(e.from) ?? 0) + 1)) : 0);
  });
  const layers = new Map<number, string[]>();
  order.forEach((id) => layers.set(depth.get(id)!, [...(layers.get(depth.get(id)!) ?? []), id]));
  const minX = Math.min(...nodes.map((n) => n.x));
  const maxX = Math.max(...nodes.map((n) => n.x + NW));
  const top = snapTo(Math.min(...nodes.map((n) => n.y)));
  const cx = (minX + maxX) / 2;
  const gap = NW + 40;
  const center = new Map<string, number>();
  const result: Record<string, Vec> = {};
  [...layers.keys()].sort((a, b) => a - b).forEach((layer) => {
    const list = layers.get(layer)!;
    const keys = list.map((id) => {
      const ins = incoming.get(id)!.filter((e) => center.has(e.from));
      if (!ins.length) return { id, key: byId.get(id)!.x + NW / 2 };
      const avg = ins.reduce((s, e) => s + center.get(e.from)! + (portRatio(e.port) - 0.5) * NW, 0) / ins.length;
      return { id, key: avg };
    }).sort((a, b) => a.key - b.key);
    if (layer === 0) {
      const width = (keys.length - 1) * gap;
      keys.forEach((k, i) => { k.key = cx - width / 2 + i * gap; });
    } else {
      const ideal = keys.map((k) => k.key);
      for (let i = 1; i < keys.length; i += 1) keys[i].key = Math.max(keys[i].key, keys[i - 1].key + gap);
      const shift = ideal.reduce((s, v) => s + v, 0) / ideal.length - keys.reduce((s, k) => s + k.key, 0) / keys.length;
      keys.forEach((k) => { k.key += shift; });
    }
    keys.forEach((k) => {
      center.set(k.id, k.key);
      result[k.id] = { x: snapTo(k.key - NW / 2), y: top + layer * (NH + 48) };
    });
  });
  return result;
}

/* ---------------------------------------------------------- components */

function Icon({ d, size = 16 }: { d: string; size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  );
}

function Field({ label, htmlFor, children, hint }: { label: string; htmlFor?: string; children: ReactNode; hint?: string }) {
  return (
    <div className="wf-field">
      <label className="wf-label" htmlFor={htmlFor}>{label}</label>
      {children}
      {hint && <p className="wf-hint">{hint}</p>}
    </div>
  );
}

function Select({ id, value, options, onChange, placeholder }: { id: string; value: string | number; options: [string, string][]; onChange: (v: string) => void; placeholder?: string }) {
  return (
    <div className="wf-select">
      <select id={id} value={String(value)} onChange={(e) => onChange(e.target.value)}>
        {placeholder && <option value="" disabled>{placeholder}</option>}
        {options.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </select>
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
    </div>
  );
}

/* --------------------------------------------------------------- editor */

export default function WorkflowEditor() {
  const reduced = useReducedMotion();
  const reducedRef = useRef(false);
  reducedRef.current = reduced;
  const [nodes, setNodes] = useState<FlowNode[]>(presetNodes);
  const [edges, setEdges] = useState<FlowEdge[]>(presetEdges);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;

  const [ready, setReady] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [layers, setLayers] = useState<{ id: string; leaving: boolean }[]>([]);
  const [drag, setDragState] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const [picker, setPicker] = useState<Picker | null>(null);
  const [reject, setReject] = useState<Reject | null>(null);
  const [fresh, setFresh] = useState<string[]>([]);
  const [toast, setToast] = useState<{ id: number; msg: string; tone: 'error' | 'info' } | null>(null);
  const [flash, setFlash] = useState<Record<string, number>>({});
  const [attention, setAttention] = useState<string[]>([]);
  const [run, setRun] = useState<RunPlan | null>(null);
  const runRef = useRef<RunPlan | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const [resultLeaving, setResultLeaving] = useState(false);
  const [, force] = useReducer((x: number) => x + 1, 0);

  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const vpRef = useRef<Viewport>({ x: 0, y: 0, k: 1 });
  const vpTween = useRef<{ from: Viewport; to: Viewport; start: number; dur: number } | null>(null);
  const tweens = useRef(new Map<string, Tween>());
  const lag = useRef(new Map<string, Lag>());
  const pathEls = useRef(new Map<string, SVGPathElement>());
  const nodeEls = useRef(new Map<string, HTMLDivElement>());
  const snapshots = useRef(new Map<string, FlowNode>());
  const focusPanel = useRef(false);
  const prevSelected = useRef<string | null>(null);
  const raf = useRef(0);
  const tickRef = useRef<(now: number) => void>(() => {});
  const gridId = `wfgrid${useId().replace(/[^a-zA-Z0-9]/g, '')}`;

  const setDrag = (d: Drag | null) => { dragRef.current = d; setDragState(d); };

  /* ---- animation clock ---- */

  const posOf = (n: FlowNode, now: number): Vec => {
    const t = tweens.current.get(n.id);
    if (!t) return { x: n.x, y: n.y };
    const e = ease(clamp((now - t.start) / t.dur, 0, 1));
    return { x: t.fx + (n.x - t.fx) * e, y: t.fy + (n.y - t.fy) * e };
  };
  const vpOf = (now: number): Viewport => {
    const t = vpTween.current;
    if (!t) return vpRef.current;
    const e = ease(clamp((now - t.start) / t.dur, 0, 1));
    return { x: t.from.x + (t.to.x - t.from.x) * e, y: t.from.y + (t.to.y - t.from.y) * e, k: t.from.k + (t.to.k - t.from.k) * e };
  };

  const kick = useCallback(() => {
    if (raf.current) return;
    raf.current = requestAnimationFrame((now) => { raf.current = 0; tickRef.current(now); });
  }, []);

  tickRef.current = (now: number) => {
    let active = false;
    const seen = new Set<string>();
    for (const n of nodesRef.current) {
      seen.add(n.id);
      const t = tweens.current.get(n.id);
      const p = posOf(n, now);
      if (t) {
        if (now - t.start >= t.dur) tweens.current.delete(n.id);
        else active = true;
      }
      const l = lag.current.get(n.id);
      if (!l || reducedRef.current || t) {
        lag.current.set(n.id, { x: p.x, y: p.y, vx: 0, vy: 0 });
        continue;
      }
      // Lightly under-damped spring: edges trail a moving node, then settle.
      l.vx = (l.vx + (p.x - l.x) * 0.3) * 0.6;
      l.vy = (l.vy + (p.y - l.y) * 0.3) * 0.6;
      l.x += l.vx;
      l.y += l.vy;
      if (Math.abs(p.x - l.x) + Math.abs(p.y - l.y) + Math.abs(l.vx) + Math.abs(l.vy) < 0.1) {
        l.x = p.x; l.y = p.y; l.vx = 0; l.vy = 0;
      } else {
        active = true;
      }
    }
    for (const id of [...lag.current.keys()]) if (!seen.has(id)) lag.current.delete(id);
    const vt = vpTween.current;
    if (vt) {
      if (now - vt.start >= vt.dur) { vpRef.current = vt.to; vpTween.current = null; } else active = true;
    }
    const r = runRef.current;
    if (r) {
      active = true;
      if (now - r.start >= r.total) {
        runRef.current = null;
        setRun(null);
        setResultLeaving(false);
        setResult(r.result);
      }
    }
    force();
    if (active) kick();
  };

  useEffect(() => { kick(); }, [nodes, edges, kick]);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  /* ---- viewport ---- */

  const toWorld = (clientX: number, clientY: number): Vec => {
    const r = canvasRef.current!.getBoundingClientRect();
    const v = vpOf(performance.now());
    return { x: (clientX - r.left - v.x) / v.k, y: (clientY - r.top - v.y) / v.k };
  };

  const tweenVp = (to: Viewport, dur = 320) => {
    if (reducedRef.current) { vpRef.current = to; vpTween.current = null; force(); return; }
    const now = performance.now();
    vpTween.current = { from: vpOf(now), to, start: now, dur };
    kick();
  };

  const fitTo = (list: { x: number; y: number }[], animate: boolean) => {
    const el = canvasRef.current;
    if (!el || !list.length) return;
    const W = el.clientWidth;
    const H = el.clientHeight;
    const minX = Math.min(...list.map((n) => n.x));
    const minY = Math.min(...list.map((n) => n.y));
    const bw = Math.max(...list.map((n) => n.x + NW)) - minX;
    const bh = Math.max(...list.map((n) => n.y + NH)) - minY;
    const padX = W < 560 ? 20 : 56;
    const padY = W < 560 ? 20 : 32;
    const k = clamp(Math.min((W - padX * 2) / bw, (H - padY * 2) / bh), 0.45, 1);
    const to = { k, x: (W - bw * k) / 2 - minX * k, y: (H - bh * k) / 2 - minY * k };
    if (animate) tweenVp(to, 460);
    else { vpRef.current = to; vpTween.current = null; force(); }
  };

  useLayoutEffect(() => {
    fitTo(nodesRef.current, false);
    setReady(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const zoomAt = (factor: number, px: number, py: number, animate: boolean) => {
    const v = vpOf(performance.now());
    const k = clamp(v.k * factor, 0.4, 1.8);
    const to = { k, x: px - (px - v.x) * (k / v.k), y: py - (py - v.y) * (k / v.k) };
    if (animate) tweenVp(to, 200);
    else { vpTween.current = null; vpRef.current = to; force(); }
  };

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement).closest('.wf-panel, .wf-picker, .wf-result')) return;
      // A plain wheel scrolls the page. Only Ctrl/⌘ + wheel (and trackpad pinch, which
      // browsers report as ctrlKey) zooms the canvas.
      if (!e.ctrlKey && !e.metaKey) { hintRef.current(); return; }
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-delta * 0.0016), e.clientX - r.left, e.clientY - r.top, false);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Pan so the selected step sits in the part of the canvas the panel leaves free.
   * The steps connected to it are kept in view too when they fit; otherwise the
   * selected step wins.
   */
  const ensureVisible = (id: string) => {
    const el = canvasRef.current;
    const n = nodesRef.current.find((x) => x.id === id);
    if (!el || !n) return;
    const v = vpOf(performance.now());
    const W = el.clientWidth;
    const H = el.clientHeight;
    const compact = W < 720;
    const area = { left: 24, top: 16, right: W - (compact ? 0 : PANEL_W + 12) - 24, bottom: H - (compact ? H * 0.58 : 0) - 16 };
    const neighbourIds = new Set(edgesRef.current.flatMap((e) => (e.from === id ? [e.to] : e.to === id ? [e.from] : [])));
    const neighbours = nodesRef.current.filter((x) => neighbourIds.has(x.id));
    const box = (list: FlowNode[]) => ({
      l: Math.min(...list.map((x) => x.x)) * v.k + v.x,
      t: Math.min(...list.map((x) => x.y)) * v.k + v.y,
      r: Math.max(...list.map((x) => x.x + NW)) * v.k + v.x,
      b: Math.max(...list.map((x) => x.y + NH)) * v.k + v.y,
    });
    let b = box([n, ...neighbours]);
    if (b.r - b.l > area.right - area.left || b.b - b.t > area.bottom - area.top) b = box([n]);
    let dx = 0;
    let dy = 0;
    if (b.r > area.right) dx = area.right - b.r;
    if (b.l + dx < area.left) dx = area.left - b.l;
    if (b.b > area.bottom) dy = area.bottom - b.b;
    if (b.t + dy < area.top) dy = area.top - b.t;
    if (dx || dy) tweenVp({ ...v, x: v.x + dx, y: v.y + dy }, 300);
  };

  /* ---- wheel hint ---- */

  const [wheelHint, setWheelHint] = useState(false);
  const [modKey, setModKey] = useState('Ctrl');
  const hintTimer = useRef(0);
  const hintRef = useRef(() => {});
  hintRef.current = () => {
    setWheelHint(true);
    window.clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setWheelHint(false), 1400);
  };
  useEffect(() => {
    if (/Mac|iPhone|iPad/.test(navigator.platform)) setModKey('⌘');
    return () => window.clearTimeout(hintTimer.current);
  }, []);

  /* ---- feedback ---- */

  const showToast = (msg: string, tone: 'error' | 'info' = 'info') => {
    const id = Date.now();
    setToast({ id, msg, tone });
    window.setTimeout(() => setToast((t) => (t?.id === id ? null : t)), 2600);
  };

  const markFresh = (id: string) => {
    setFresh((f) => [...f, id]);
    window.setTimeout(() => setFresh((f) => f.filter((x) => x !== id)), 760);
  };

  /* ---- model operations ---- */

  const select = (id: string, viaKeyboard = false) => {
    focusPanel.current = viaKeyboard;
    setSelectedId(id);
    setSelectedEdge(null);
    setPicker(null);
    ensureVisible(id);
  };

  const closePanel = (returnFocus = false) => {
    const id = selectedId;
    setSelectedId(null);
    if (returnFocus && id) nodeEls.current.get(id)?.focus({ preventScroll: true });
  };

  const addNode = (type: NodeType, pos: Vec, from?: { id: string; port: Port }) => {
    const d = defaults(type);
    const id = nextId('n');
    const node: FlowNode = { id, type, x: snapTo(pos.x), y: snapTo(pos.y), ...d, born: true };
    setNodes((ns) => [...ns, node]);
    if (from) {
      const eid = nextId('e');
      setEdges((es) => [...es, { id: eid, from: from.id, to: id, port: from.port }]);
      markFresh(eid);
    }
    return id;
  };

  const addAtCenter = (type: NodeType) => {
    const el = canvasRef.current!;
    const compact = el.clientWidth < 720;
    const w = toWorld(el.getBoundingClientRect().left + el.clientWidth / 2, el.getBoundingClientRect().top + el.clientHeight / 2);
    // Nudge until the slot is free so repeated adds don't stack.
    let x = w.x - NW / 2 - (selectedId && !compact ? PANEL_W / 2 / vpRef.current.k : 0);
    let y = w.y - NH / 2;
    for (let i = 0; i < 12 && nodesRef.current.some((n) => Math.abs(n.x - snapTo(x)) < NW && Math.abs(n.y - snapTo(y)) < NH); i += 1) {
      x += 40; y += 40;
    }
    const id = addNode(type, { x, y });
    window.setTimeout(() => nodeEls.current.get(id)?.focus({ preventScroll: true }), 30);
  };

  const connect = (from: string, port: Port, to: string) => {
    const es = edgesRef.current;
    const fromNode = nodesRef.current.find((n) => n.id === from);
    const toNode = nodesRef.current.find((n) => n.id === to);
    if (!fromNode || !toNode) return;
    if (to === from || reaches(to, from, es)) {
      const now = performance.now();
      const id = Date.now();
      setReject({ id, a: portPoint(posOf(fromNode, now), port), b: inPoint(posOf(toNode, now)) });
      window.setTimeout(() => setReject((r) => (r?.id === id ? null : r)), 640);
      showToast('Loops aren’t allowed in marketing flows', 'error');
      return;
    }
    if (es.some((e) => e.from === from && e.to === to && e.port === port)) {
      showToast('These steps are already connected');
      return;
    }
    const eid = nextId('e');
    setEdges((list) => [...list, { id: eid, from, to, port }]);
    markFresh(eid);
  };

  const updateNode = (id: string, patch: { title?: string; config?: Config }) => {
    setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, title: patch.title ?? n.title, config: { ...n.config, ...patch.config } } : n)));
    setFlash((f) => ({ ...f, [id]: (f[id] ?? 0) + 1 }));
  };

  const deleteNode = (id: string) => {
    const n = nodesRef.current.find((x) => x.id === id);
    setEdges((es) => es.filter((e) => e.from !== id && e.to !== id));
    setNodes((ns) => ns.filter((x) => x.id !== id));
    if (selectedId === id) setSelectedId(null);
    showToast(`Deleted “${n?.title ?? 'step'}”. Connected steps were kept.`);
    rootRef.current?.querySelector<HTMLElement>('.wf-canvas')?.focus({ preventScroll: true });
  };

  const duplicate = (id: string) => {
    const n = nodesRef.current.find((x) => x.id === id);
    if (!n) return;
    const copy: FlowNode = { ...n, id: nextId('n'), x: n.x + 40, y: n.y + 40, title: `${n.title} copy`, config: { ...n.config }, born: true };
    setNodes((ns) => [...ns, copy]);
    window.setTimeout(() => select(copy.id), 0);
  };

  const moveAnimated = (positions: Record<string, Vec>, dur: number) => {
    const now = performance.now();
    if (!reducedRef.current) {
      nodesRef.current.forEach((n) => {
        if (!positions[n.id]) return;
        const p = posOf(n, now);
        tweens.current.set(n.id, { fx: p.x, fy: p.y, start: now, dur });
      });
    }
    setNodes((ns) => ns.map((n) => (positions[n.id] ? { ...n, ...positions[n.id] } : n)));
    kick();
  };

  const tidy = () => {
    if (!nodesRef.current.length) return;
    const positions = tidyPositions(nodesRef.current, edgesRef.current);
    moveAnimated(positions, 460);
    setPicker(null);
    fitTo(Object.values(positions), true);
  };

  const reset = () => {
    tweens.current.clear();
    lag.current.clear();
    runRef.current = null;
    setRun(null);
    setResult(null);
    setSelectedId(null);
    setSelectedEdge(null);
    setPicker(null);
    const ns = presetNodes();
    setNodes(ns);
    setEdges(presetEdges());
    fitTo(ns, true);
  };

  const startRun = () => {
    if (runRef.current) return;
    setResult(null);
    const ns = nodesRef.current;
    if (!ns.some((n) => n.type === 'trigger')) { showToast('Add a Trigger to start the flow', 'error'); return; }
    const reach = reachableFromTriggers(ns, edgesRef.current);
    const missing = ns.filter((n) => reach.has(n.id) && !isConfigured(n));
    if (missing.length) {
      setAttention(missing.map((n) => n.id));
      window.setTimeout(() => setAttention([]), 480);
      showToast(`${missing.length} step${missing.length > 1 ? 's need' : ' needs'} setup before running`, 'error');
      return;
    }
    setPicker(null);
    setSelectedId(null);
    setSelectedEdge(null);
    const plan = computePlan(ns, edgesRef.current);
    if (plan.result.skipped.length) {
      const k = plan.result.skipped.length;
      showToast(`${k} unconnected step${k > 1 ? 's' : ''} will be skipped`);
    }
    if (reducedRef.current) { setResultLeaving(false); setResult(plan.result); return; }
    const r: RunPlan = { ...plan, start: performance.now() + 120 };
    runRef.current = r;
    setRun(r);
    kick();
  };

  const closeResult = () => {
    if (reducedRef.current) { setResult(null); return; }
    setResultLeaving(true);
    window.setTimeout(() => { setResult(null); setResultLeaving(false); }, 200);
  };

  /* ---- panel layers (cross-fade between nodes) ---- */

  useEffect(() => {
    const prev = prevSelected.current;
    prevSelected.current = selectedId;
    if (!selectedId) return;
    if (!prev || reducedRef.current) { setLayers([{ id: selectedId, leaving: false }]); return; }
    if (prev === selectedId) return;
    setLayers([{ id: prev, leaving: true }, { id: selectedId, leaving: false }]);
    const t = window.setTimeout(() => setLayers((ls) => ls.filter((l) => !l.leaving)), 240);
    return () => window.clearTimeout(t);
  }, [selectedId]);

  useEffect(() => {
    if (!selectedId || !focusPanel.current) return;
    focusPanel.current = false;
    const t = window.setTimeout(() => panelRef.current?.querySelector<HTMLElement>('.wf-panel-layer:not(.is-leaving) input, .wf-panel-layer:not(.is-leaving) select')?.focus({ preventScroll: true }), 60);
    return () => window.clearTimeout(t);
  }, [selectedId]);

  useEffect(() => {
    if (!picker) return;
    const t = window.setTimeout(() => pickerRef.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true }), 20);
    return () => window.clearTimeout(t);
  }, [picker]);

  /* ---- pointer handling ---- */

  const findSnap = (w: Vec, from: string) => {
    let best: string | null = null;
    let bestD = Infinity;
    const now = performance.now();
    for (const n of nodesRef.current) {
      if (n.type === 'trigger') continue;
      const p = posOf(n, now);
      const ip = inPoint(p);
      const d = Math.hypot(w.x - ip.x, w.y - ip.y);
      const inside = n.id === from
        ? w.x > p.x && w.x < p.x + NW && w.y > p.y && w.y < p.y + NH - 26
        : w.x > p.x - 12 && w.x < p.x + NW + 12 && w.y > p.y - 18 && w.y < p.y + NH + 12;
      if ((inside || (n.id !== from && d < 56)) && d < bestD) { best = n.id; bestD = d; }
    }
    return best;
  };

  const openPickerBelow = (from: string, port: Port) => {
    const n = nodesRef.current.find((x) => x.id === from);
    if (!n) return;
    const pt = portPoint(n, port);
    setSelectedEdge(null);
    setPicker({ from, port, x: pt.x, y: pt.y + 64 });
  };

  const moveRef = useRef<(e: PointerEvent) => void>(() => {});
  const upRef = useRef<(e: PointerEvent) => void>(() => {});

  moveRef.current = (e: PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const moved = d.moved || Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 4;
    if (!moved) return;
    switch (d.kind) {
      case 'pan': {
        vpTween.current = null;
        vpRef.current = { ...vpRef.current, x: d.vx + e.clientX - d.sx, y: d.vy + e.clientY - d.sy };
        if (!d.moved) setDrag({ ...d, moved: true });
        force();
        break;
      }
      case 'node': {
        const w = toWorld(e.clientX, e.clientY);
        const x = w.x - d.offX;
        const y = w.y - d.offY;
        setNodes((ns) => ns.map((n) => (n.id === d.id ? { ...n, x, y } : n)));
        if (!d.moved) setDrag({ ...d, moved: true });
        break;
      }
      case 'wire': {
        const w = toWorld(e.clientX, e.clientY);
        setDrag({ ...d, x: w.x, y: w.y, snap: findSnap(w, d.from), moved: true });
        break;
      }
      case 'palette': {
        const r = canvasRef.current!.getBoundingClientRect();
        const over = e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom;
        const w = toWorld(e.clientX, e.clientY);
        setDrag({ ...d, cx: e.clientX, cy: e.clientY, over, drop: { x: snapTo(w.x - NW / 2), y: snapTo(w.y - NH / 2) }, moved: true });
        break;
      }
    }
  };

  upRef.current = () => {
    const d = dragRef.current;
    if (!d) return;
    setDrag(null);
    switch (d.kind) {
      case 'pan':
        if (!d.moved) { setSelectedId(null); setSelectedEdge(null); setPicker(null); }
        break;
      case 'node': {
        if (!d.moved) { select(d.id); break; }
        const n = nodesRef.current.find((x) => x.id === d.id);
        if (n) moveAnimated({ [n.id]: { x: snapTo(n.x), y: snapTo(n.y) } }, 200);
        break;
      }
      case 'wire':
        if (!d.moved) openPickerBelow(d.from, d.port);
        else if (d.snap) connect(d.from, d.port, d.snap);
        else setPicker({ from: d.from, port: d.port, x: d.x, y: d.y });
        break;
      case 'palette':
        if (!d.moved) addAtCenter(d.type);
        else if (d.over) addNode(d.type, d.drop);
        break;
    }
  };

  useEffect(() => {
    const move = (e: PointerEvent) => moveRef.current(e);
    const up = (e: PointerEvent) => upRef.current(e);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, []);

  const onCanvasPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 || runRef.current) return;
    const v = vpOf(performance.now());
    vpRef.current = v;
    vpTween.current = null;
    dragRef.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: v.x, vy: v.y, moved: false };
  };

  const onNodePointerDown = (e: ReactPointerEvent, n: FlowNode) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const now = performance.now();
    const p = posOf(n, now);
    if (tweens.current.has(n.id)) {
      tweens.current.delete(n.id);
      setNodes((ns) => ns.map((x) => (x.id === n.id ? { ...x, x: p.x, y: p.y } : x)));
    }
    const w = toWorld(e.clientX, e.clientY);
    dragRef.current = { kind: 'node', id: n.id, sx: e.clientX, sy: e.clientY, offX: w.x - p.x, offY: w.y - p.y, moved: false };
  };

  const onPortPointerDown = (e: ReactPointerEvent, n: FlowNode, port: Port) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const pt = portPoint(posOf(n, performance.now()), port);
    setPicker(null);
    setDrag({ kind: 'wire', from: n.id, port, sx: e.clientX, sy: e.clientY, x: pt.x, y: pt.y, snap: null, moved: false });
  };

  const onPalettePointerDown = (e: ReactPointerEvent, type: NodeType) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragRef.current = { kind: 'palette', type, sx: e.clientX, sy: e.clientY, cx: e.clientX, cy: e.clientY, over: false, drop: { x: 0, y: 0 }, moved: false };
  };

  /* ---- keyboard ---- */

  const onNodeKeyDown = (e: ReactKeyboardEvent, n: FlowNode) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(n.id, true); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteNode(n.id); return; }
    const step = e.shiftKey ? GRID * 3 : GRID;
    const delta: Record<string, Vec> = { ArrowLeft: { x: -step, y: 0 }, ArrowRight: { x: step, y: 0 }, ArrowUp: { x: 0, y: -step }, ArrowDown: { x: 0, y: step } };
    const dv = delta[e.key];
    if (dv) { e.preventDefault(); moveAnimated({ [n.id]: { x: n.x + dv.x, y: n.y + dv.y } }, 140); }
  };

  const onRootKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== 'Escape') return;
    if (picker) { const from = picker.from; setPicker(null); nodeEls.current.get(from)?.focus({ preventScroll: true }); return; }
    if (selectedEdge) { setSelectedEdge(null); return; }
    if (selectedId) { closePanel(true); return; }
    if (result) closeResult();
  };

  const onPortClick = (e: ReactMouseEvent, n: FlowNode, port: Port) => {
    // Keyboard activation only (pointer clicks are handled on pointerup).
    if (e.detail === 0) openPickerBelow(n.id, port);
  };

  /* ---- render ---- */

  const now = performance.now();
  const v = vpOf(now);
  const pos = new Map(nodes.map((n) => [n.id, posOf(n, now)]));
  const lagPos = (id: string) => lag.current.get(id) ?? pos.get(id)!;
  const elapsed = run ? now - run.start : -1;
  nodes.forEach((n) => snapshots.current.set(n.id, n));
  const panelOpen = Boolean(selectedId && nodes.some((n) => n.id === selectedId));
  const lifted = drag?.kind === 'node' && drag.moved ? drag.id : null;
  const reach = reachableFromTriggers(nodes, edges);
  const indegree = new Map<string, number>();
  edges.forEach((e) => indegree.set(e.to, (indegree.get(e.to) ?? 0) + 1));
  const isMerge = (n: FlowNode) => n.type === 'delay' && (indegree.get(n.id) ?? 0) >= 2;
  const iconOf = (n: FlowNode) => (isMerge(n) ? MERGE_ICON : META[n.type].icon);
  const typeLabelOf = (n: FlowNode) => (isMerge(n) ? 'Merge · Delay' : META[n.type].label);
  const snapTarget = drag?.kind === 'wire' ? drag.snap : null;

  const midpoint = (id: string): Vec | null => {
    const el = pathEls.current.get(id);
    if (!el) return null;
    try {
      const pt = el.getPointAtLength(el.getTotalLength() / 2);
      return { x: pt.x, y: pt.y };
    } catch {
      return null;
    }
  };

  let wirePreview: ReactNode = null;
  if (drag?.kind === 'wire' && drag.moved) {
    const from = nodes.find((n) => n.id === drag.from);
    if (from) {
      const a = portPoint(pos.get(from.id)!, drag.port);
      const target = drag.snap ? nodes.find((n) => n.id === drag.snap) : null;
      const b = target ? inPoint(pos.get(target.id)!) : { x: drag.x, y: drag.y };
      wirePreview = <path className={cx('wf-wire', target && 'is-snapped')} d={edgePath(a, b)} />;
    }
  } else if (picker) {
    const from = nodes.find((n) => n.id === picker.from);
    if (from) wirePreview = <path className="wf-wire" d={edgePath(portPoint(pos.get(from.id)!, picker.port), { x: picker.x, y: picker.y })} />;
  }

  const renderPanel = (n: FlowNode) => {
    const c = n.config;
    const f = (key: string) => `wf-${key}-${n.id}`;
    const set = (patch: Config) => updateNode(n.id, { config: patch });
    let body: ReactNode = null;
    if (n.type === 'trigger') {
      body = (
        <>
          <Field label="Segment" htmlFor={f('segment')} hint="Users who match enter the flow once.">
            <Select id={f('segment')} value={c.segment} options={SEGMENTS} placeholder="Choose a segment" onChange={(segment) => set({ segment })} />
          </Field>
          <Field label="Region" htmlFor={f('region')}>
            <Select id={f('region')} value={c.region} options={REGIONS} onChange={(region) => set({ region })} />
          </Field>
          <label className="wf-check">
            <input type="checkbox" checked={c.consent === 'yes'} onChange={(e) => set({ consent: e.target.checked ? 'yes' : 'no' })} />
            <span>Only users opted in to marketing</span>
          </label>
        </>
      );
    } else if (n.type === 'branch') {
      const a = Number(c.split);
      body = (
        <Field label="Traffic split" htmlFor={f('split')} hint="Each user is assigned to one path at random.">
          <div className="wf-split">
            <div className="wf-split-values" aria-hidden="true"><span><b>A</b> {a}%</span><span><b>B</b> {100 - a}%</span></div>
            <input id={f('split')} className="wf-range" style={{ '--pct': `${((a - 10) / 80) * 100}%` } as CSSProperties} type="range" min={10} max={90} step={5} value={a} aria-valuetext={`Path A ${a} percent, path B ${100 - a} percent`} onChange={(e) => set({ split: Number(e.target.value) })} />
          </div>
        </Field>
      );
    } else if (n.type === 'action') {
      const email = c.channel === 'email';
      body = (
        <>
          <div className="wf-field">
            <span className="wf-label" id={f('channel-label')}>Channel</span>
            <div className="wf-segmented" role="radiogroup" aria-labelledby={f('channel-label')}>
              {[['push', 'Push'], ['email', 'Email']].map(([k, label]) => (
                <label key={k} className={cx(c.channel === k && 'is-on')}>
                  <input type="radio" name={f('channel')} value={k} checked={c.channel === k} onChange={() => set({ channel: k })} />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </div>
          <Field label={email ? 'Subject line' : 'Message'} htmlFor={f('message')}>
            <textarea id={f('message')} rows={3} value={String(c.message)} placeholder={email ? 'e.g. A few things you left behind' : 'e.g. Your cart is saved for you'} onChange={(e) => set({ message: e.target.value })} />
          </Field>
          <Field label="Send time" htmlFor={f('timing')}>
            <Select id={f('timing')} value={c.timing} options={TIMINGS} onChange={(timing) => set({ timing })} />
          </Field>
        </>
      );
    } else if (n.type === 'delay') {
      body = (
        <Field label="Wait for" htmlFor={f('amount')}>
          <div className="wf-inline">
            <input id={f('amount')} type="number" min={1} max={30} value={Number(c.amount)} onChange={(e) => set({ amount: clamp(Number(e.target.value) || 1, 1, 30) })} />
            <Select id={f('unit')} value={c.unit} options={[['hours', 'hours'], ['days', 'days']]} onChange={(unit) => set({ unit })} />
          </div>
        </Field>
      );
    } else {
      body = (
        <>
          <Field label="Conversion goal" htmlFor={f('goal')}>
            <Select id={f('goal')} value={c.goal} options={GOALS} placeholder="Choose a goal" onChange={(goal) => set({ goal })} />
          </Field>
          <Field label="Attribution window" htmlFor={f('window')}>
            <Select id={f('window')} value={c.window} options={WINDOWS} onChange={(window) => set({ window: Number(window) })} />
          </Field>
        </>
      );
    }
    return (
      <>
        <header className="wf-panel-head">
          <span className={`wf-ico wf-ico-${n.type}`}><Icon d={iconOf(n)} /></span>
          <div className="wf-panel-heading">
            <p className="wf-panel-type">{typeLabelOf(n)}</p>
            <h4 className="wf-panel-title">{n.title || 'Untitled step'}</h4>
          </div>
          <button type="button" className="wf-icon-btn" aria-label="Close settings" onClick={() => closePanel(true)}>
            <Icon d="M4 4l8 8M12 4l-8 8" />
          </button>
        </header>
        <div className="wf-panel-body">
          {n.type !== 'trigger' && !reach.has(n.id) && <p className="wf-panel-note is-neutral"><span className="wf-dot-muted" aria-hidden="true" />Not connected to a Trigger yet. Run will skip this step until a path leads here.</p>}
          {!isConfigured(n) && <p className="wf-panel-note"><span className="wf-dot-warn" aria-hidden="true" />Finish the highlighted fields to include this step in a run.</p>}
          <Field label="Name" htmlFor={f('name')}>
            <input id={f('name')} type="text" value={n.title} maxLength={40} onChange={(e) => updateNode(n.id, { title: e.target.value })} />
          </Field>
          {body}
        </div>
        <footer className="wf-panel-foot">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => duplicate(n.id)}>Duplicate</button>
          <button type="button" className="btn btn-danger btn-sm" onClick={() => deleteNode(n.id)}>Delete</button>
        </footer>
      </>
    );
  };

  const picked = picker ? (() => {
    const el = canvasRef.current;
    const W = el?.clientWidth ?? 800;
    const H = el?.clientHeight ?? 600;
    return { x: clamp(picker.x * v.k + v.x - 8, 8, W - 216), y: clamp(picker.y * v.k + v.y + 6, 8, H - 230) };
  })() : null;

  return (
    <div className="wf" ref={rootRef} onKeyDown={onRootKeyDown}>
      <div className="wf-toolbar">
        <div className="wf-toolbar-title">
          <span className="wf-flowname">Cart recovery</span>
          <span className="wf-chip">Draft</span>
        </div>
        <div className="wf-toolbar-actions">
          <div className="wf-zoom" role="group" aria-label="Zoom">
            <button type="button" aria-label="Zoom out" onClick={() => { const el = canvasRef.current!; zoomAt(1 / 1.2, el.clientWidth / 2, el.clientHeight / 2, true); }}><Icon d="M4 8h8" /></button>
            <span className="wf-zoom-value" aria-live="off">{Math.round(v.k * 100)}%</span>
            <button type="button" aria-label="Zoom in" onClick={() => { const el = canvasRef.current!; zoomAt(1.2, el.clientWidth / 2, el.clientHeight / 2, true); }}><Icon d="M4 8h8M8 4v8" /></button>
            <button type="button" aria-label="Fit flow to view" onClick={() => fitTo(nodesRef.current, true)}><Icon d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" /></button>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={reset} aria-label="Reset flow">Reset</button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={tidy}>
            <Icon d="M2.5 3.5h11M5 8h6M6.5 12.5h3" />Tidy layout
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={startRun} disabled={Boolean(run)}>
            <Icon d="M5 3.5v9l7-4.5-7-4.5Z" />{run ? 'Running…' : 'Run'}
          </button>
        </div>
      </div>

      <div className="wf-body">
        <aside className="wf-palette" aria-label="Step library">
          <p className="wf-palette-title">Steps</p>
          <ul>
            {TYPE_ORDER.map((type) => (
              <li key={type}>
                <button
                  type="button"
                  className="wf-palette-item"
                  onPointerDown={(e) => onPalettePointerDown(e, type)}
                  onClick={(e) => { if (e.detail === 0) addAtCenter(type); }}
                  aria-label={`Add ${META[type].label} step. ${META[type].hint}.`}
                >
                  <span className={`wf-ico wf-ico-${type}`}><Icon d={META[type].icon} /></span>
                  <span className="wf-palette-text"><span>{META[type].label}</span><small>{META[type].hint}</small></span>
                </button>
              </li>
            ))}
          </ul>
          <p className="wf-palette-tip">Drag onto the canvas, or drag from a node’s bottom port.</p>
        </aside>

        <div
          className={cx('wf-canvas', drag?.kind === 'pan' && drag.moved && 'is-panning', ready && 'is-ready')}
          ref={canvasRef}
          onPointerDown={onCanvasPointerDown}
          tabIndex={-1}
          aria-label="Workflow canvas"
          role="region"
        >
          <svg className="wf-grid" aria-hidden="true">
            <defs>
              <pattern id={gridId} width={GRID} height={GRID} patternUnits="userSpaceOnUse" patternTransform={`translate(${v.x} ${v.y}) scale(${v.k})`}>
                <circle cx="1" cy="1" r="1" />
              </pattern>
            </defs>
            <rect width="100%" height="100%" fill={`url(#${gridId})`} />
          </svg>

          <div className="wf-world" style={{ transform: `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.k})` }}>
            <svg className="wf-edges" aria-hidden="true">
              {edges.map((e) => {
                if (!pos.has(e.from) || !pos.has(e.to)) return null;
                const d = edgePath(portPoint(lagPos(e.from), e.port), inPoint(lagPos(e.to)));
                const t = run?.edgeT[e.id];
                return (
                  <g key={e.id}>
                    <path
                      d={d}
                      className={cx('wf-edge', selectedEdge === e.id && 'is-selected')}
                      ref={(el) => { if (el) pathEls.current.set(e.id, el); else pathEls.current.delete(e.id); }}
                    />
                    <path d={d} className={cx('wf-edge-run', t && elapsed >= t[0] && 'is-on')} />
                    {fresh.includes(e.id) && <path d={d} className="wf-edge-flow" pathLength={100} />}
                    <path
                      d={d}
                      className="wf-edge-hit"
                      onPointerDown={(ev) => ev.stopPropagation()}
                      onClick={() => { setPicker(null); setSelectedEdge(e.id); }}
                    />
                  </g>
                );
              })}
              {wirePreview}
              {reject && (
                <g className="wf-reject" key={reject.id}>
                  <path d={edgePath(reject.a, reject.b)} />
                  <circle cx={reject.b.x} cy={reject.b.y} r="5" />
                </g>
              )}
              {run && edges.map((e) => {
                const t = run.edgeT[e.id];
                if (!t || elapsed < t[0] || elapsed > t[1] + 60) return null;
                const el = pathEls.current.get(e.id);
                if (!el) return null;
                const p = ease(clamp((elapsed - t[0]) / (t[1] - t[0]), 0, 1));
                const pt = el.getPointAtLength(p * el.getTotalLength());
                const fade = clamp((t[1] + 60 - elapsed) / 120, 0, 1);
                return (
                  <g key={`dot-${e.id}`} transform={`translate(${pt.x} ${pt.y})`} opacity={fade}>
                    <circle r="10" className="wf-dot-glow" />
                    <circle r="4.5" className="wf-dot" />
                  </g>
                );
              })}
            </svg>

            {drag?.kind === 'palette' && drag.moved && drag.over && (
              <div className="wf-drop" style={{ transform: `translate3d(${drag.drop.x}px, ${drag.drop.y}px, 0)` }} aria-hidden="true">
                <span className={`wf-ico wf-ico-${drag.type}`}><Icon d={META[drag.type].icon} /></span>
                {META[drag.type].label}
              </div>
            )}

            {nodes.map((n) => {
              const p = pos.get(n.id)!;
              const ok = isConfigured(n);
              const t = run?.nodeT[n.id];
              const active = t !== undefined && elapsed >= t && elapsed < t + 560;
              const done = t !== undefined && elapsed >= t + 560;
              const summary = summaryOf(n);
              const orphan = n.type !== 'trigger' && !reach.has(n.id);
              return (
                <div
                  key={n.id}
                  className={cx('wf-node', lifted === n.id && 'is-lifted', selectedId === n.id && 'is-selected')}
                  style={{ transform: `translate3d(${p.x}px, ${p.y}px, 0)` }}
                >
                  <div
                    ref={(el) => { if (el) nodeEls.current.set(n.id, el); else nodeEls.current.delete(n.id); }}
                    className={cx(
                      'wf-card',
                      n.born && 'is-born',
                      `wf-card-${n.type}`,
                      selectedId === n.id && 'is-selected',
                      snapTarget === n.id && 'is-target',
                      active && 'is-active',
                      done && 'is-done',
                      attention.includes(n.id) && 'is-attention',
                    )}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selectedId === n.id}
                    aria-label={`${typeLabelOf(n)} step: ${n.title}. ${summary}.${orphan ? ' Not connected; Run will skip it.' : ''}${ok ? '' : ' Needs setup.'} Press Enter to edit, arrow keys to move.`}
                    onPointerDown={(e) => onNodePointerDown(e, n)}
                    onKeyDown={(e) => onNodeKeyDown(e, n)}
                  >
                    <div className="wf-card-head">
                      <span className={`wf-ico wf-ico-${n.type}`}><Icon d={iconOf(n)} /></span>
                      <span className="wf-card-type">{typeLabelOf(n)}</span>
                      {orphan
                        ? <span className="wf-badge-muted"><span className="wf-dot-muted" aria-hidden="true" />Not connected</span>
                        : !ok && <span className="wf-badge-warn"><span className="wf-dot-warn" aria-hidden="true" />Setup</span>}
                    </div>
                    <div className="wf-card-title">{n.title || 'Untitled step'}</div>
                    <div key={flash[n.id] ?? 0} className={cx('wf-card-summary', Boolean(flash[n.id]) && 'is-flash', !ok && 'is-empty')}>{summary}</div>
                  </div>
                  {n.type !== 'trigger' && <span className={cx('wf-port-in', snapTarget === n.id && 'is-snap')} aria-hidden="true" />}
                  {outPorts(n.type).map((port) => (
                    <button
                      key={port}
                      type="button"
                      className={cx('wf-port', port !== 'out' && 'wf-port-labeled', drag?.kind === 'wire' && drag.from === n.id && drag.port === port && 'is-dragging')}
                      style={{ left: NW * portRatio(port) }}
                      aria-label={`Add a step after ${n.title}${port === 'out' ? '' : `, path ${port.toUpperCase()}`}`}
                      onPointerDown={(e) => onPortPointerDown(e, n, port)}
                      onClick={(e) => onPortClick(e, n, port)}
                    >
                      {port !== 'out' && <span>{port.toUpperCase()}</span>}
                    </button>
                  ))}
                </div>
              );
            })}

            {run && edges.map((e) => {
              const label = run.edgeLabel[e.id];
              const t = run.edgeT[e.id];
              const m = label && t && elapsed >= t[0] ? midpoint(e.id) : null;
              return m ? (
                <span key={`lbl-${e.id}`} className="wf-edge-label" style={{ transform: `translate3d(${m.x}px, ${m.y}px, 0) translate(-50%, -50%)` }}>{label}</span>
              ) : null;
            })}

            {selectedEdge && (() => {
              const m = midpoint(selectedEdge);
              return m ? (
                <button
                  type="button"
                  className="wf-edge-remove"
                  style={{ transform: `translate3d(${m.x}px, ${m.y}px, 0) translate(-50%, -50%)` }}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => { setEdges((es) => es.filter((x) => x.id !== selectedEdge)); setSelectedEdge(null); }}
                  aria-label="Remove connection"
                >
                  <Icon d="M4 4l8 8M12 4l-8 8" size={12} />
                </button>
              ) : null;
            })()}
          </div>

          {!nodes.length && <p className="wf-empty">Drag a <b>Trigger</b> here to start a flow.</p>}

          {picker && picked && (
            <div
              ref={pickerRef}
              className="wf-picker"
              role="menu"
              aria-label="Choose the next step"
              style={{ left: picked.x, top: picked.y }}
              onPointerDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                e.preventDefault();
                const items = [...(pickerRef.current?.querySelectorAll<HTMLElement>('button') ?? [])];
                const i = items.indexOf(document.activeElement as HTMLElement);
                items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
              }}
            >
              <p className="wf-picker-title">Add next step</p>
              {TYPE_ORDER.filter((t) => t !== 'trigger').map((type) => (
                <button
                  key={type}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const pk = picker;
                    setPicker(null);
                    const id = addNode(type, { x: pk.x - NW / 2, y: pk.y + 4 }, { id: pk.from, port: pk.port });
                    window.setTimeout(() => nodeEls.current.get(id)?.focus({ preventScroll: true }), 30);
                  }}
                >
                  <span className={`wf-ico wf-ico-${type}`}><Icon d={META[type].icon} /></span>
                  <span>{META[type].label}</span>
                </button>
              ))}
            </div>
          )}

          {result && (
            <div className={cx('wf-result', resultLeaving && 'is-leaving')} role="dialog" aria-label="Run results" onPointerDown={(e) => e.stopPropagation()}>
              <div className="wf-result-head">
                <div>
                  <p className="wf-result-eyebrow">Run complete <span className="wf-chip">Simulated data</span></p>
                  <p className="wf-result-big">{result.hasEnd ? `${(result.rate * 100).toFixed(1)}%` : '—'} <span>conversion rate</span></p>
                </div>
                <button type="button" className="wf-icon-btn" aria-label="Close results" onClick={closeResult}><Icon d="M4 4l8 8M12 4l-8 8" /></button>
              </div>
              <dl className="wf-result-stats">
                <div><dt>Entered</dt><dd>{fmt(result.entered)}</dd></div>
                <div><dt>Messages sent</dt><dd>{fmt(result.sent)}</dd></div>
                <div><dt>Conversions</dt><dd>{fmt(result.conv)}</dd></div>
              </dl>
              {result.actions.length > 0 && (
                <ul className="wf-result-rows">
                  {result.actions.map((a) => (
                    <li key={a.id}>
                      <span className="wf-result-name">{a.title}<small>{a.channel === 'email' ? 'Email' : 'Push'} · {fmt(a.sent)} sent</small></span>
                      <span className="wf-result-bar" aria-hidden="true"><span style={{ transform: `scaleX(${Math.min(1, a.rate / 0.06)})` }} /></span>
                      <span className="wf-result-rate">{(a.rate * 100).toFixed(1)}%</span>
                    </li>
                  ))}
                </ul>
              )}
              {!result.hasEnd && <p className="wf-result-note">Add an End step to measure conversion.</p>}
              {result.skipped.length > 0 && <p className="wf-result-note">Skipped {result.skipped.length} unconnected step{result.skipped.length > 1 ? 's' : ''}: {result.skipped.join(', ')}.</p>}
            </div>
          )}

          <p className={cx('wf-wheel-hint', wheelHint && 'is-on')} aria-hidden="true">Hold {modKey} and scroll to zoom</p>

          <div className="wf-toast-region" role="status" aria-live="polite">
            {toast && <div key={toast.id} className={cx('wf-toast', toast.tone === 'error' && 'is-error')}>{toast.tone === 'error' && <Icon d="M8 5v3.5M8 11h.01M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12Z" />}{toast.msg}</div>}
          </div>

          <aside ref={panelRef} className={cx('wf-panel', panelOpen && 'is-open')} aria-label="Step settings" inert={!panelOpen} onPointerDown={(e) => e.stopPropagation()}>
            {layers.map((l) => {
              const n = nodes.find((x) => x.id === l.id) ?? snapshots.current.get(l.id);
              return n ? (
                <div key={l.id} className={cx('wf-panel-layer', l.leaving ? 'is-leaving' : 'is-entering')} aria-hidden={l.leaving || undefined} inert={l.leaving}>
                  {renderPanel(n)}
                </div>
              ) : null;
            })}
          </aside>
        </div>
      </div>

      {drag?.kind === 'palette' && drag.moved && typeof document !== 'undefined' && createPortal(
        <div className={cx('wf-ghost', drag.over && 'is-over')} style={{ transform: `translate3d(${drag.cx + 12}px, ${drag.cy + 12}px, 0)` }} aria-hidden="true">
          <span className={`wf-ico wf-ico-${drag.type}`}><Icon d={META[drag.type].icon} /></span>
          {META[drag.type].label}
        </div>,
        document.body,
      )}
    </div>
  );
}
