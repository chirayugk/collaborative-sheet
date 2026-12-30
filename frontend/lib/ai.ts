import * as Y from 'yjs';
import { API, requestJson } from './api';
import { bounds, entries, frame, LOCAL, type ElementMap, type Elements, type Frame, type Point } from './document';

export type NodeKind = 'client' | 'service' | 'database' | 'cache' | 'queue' | 'storage' | 'external' | 'process' | 'decision';
export type Design = {
  reply: string;
  title: string;
  layout: 'diagram' | 'sections' | 'none';
  updates_previous: boolean;
  nodes: { id: string; label: string; detail: string; kind: NodeKind; layer: number }[];
  edges: { source: string; target: string; label: string }[];
  sections: { title: string; items: string[] }[];
};
export type Summary = { summary: string; key_points: string[]; decisions: string[]; action_items: { task: string; owner: string | null }[] };
export type Turn = { role: 'user' | 'assistant'; content: string };
export type Changes = {
  since: string;
  editors: string[];
  counts: { added: number; edited: number; moved: number; removed: number };
  items: { change: 'added' | 'edited' | 'moved' | 'removed'; kind: string; before: string; after: string }[];
};
export type TextAction = 'rewrite' | 'shorten' | 'grammar' | 'expand' | 'translate';

type Spec = {
  id: string; kind: 'text' | 'line'; frame: Frame; color: string; role?: string;
  text?: string; fill?: string; border?: string; fontSize?: number; reverse?: boolean; arrow?: 'start' | 'end';
};
/** A change shown only to this person until they press Keep. */
export type Proposal = {
  title: string;
  lineage?: string;
  adds: Spec[];
  moves: { id: string; frame: Frame }[];
  removes: string[];
};

const WIDTH = 1600, MARGIN = 40, INK = '#18243a';
const NODE_COLORS: Record<NodeKind, [string, string]> = {
  client: ['#e0f2fe', '#0369a1'], service: ['#eef2ff', '#4338ca'], database: ['#dcfce7', '#15803d'],
  cache: ['#ffedd5', '#c2410c'], queue: ['#fef9c3', '#a16207'], storage: ['#ccfbf1', '#0f766e'],
  external: ['#f1f5f9', '#475569'], process: ['#eef2ff', '#4338ca'], decision: ['#fce7f3', '#be185d']
};
const NOTE_COLORS = ['#fef9c3', '#dbeafe', '#dcfce7', '#fce7f3', '#ffedd5', '#ede9fe'];

const aiPath = (sheetId: string, action: string) => `/api/sheets/${sheetId}/ai/${action}`;
export const getAiStatus = (sheetId: string) => requestJson<{ enabled: boolean; remaining: number }>(aiPath(sheetId, 'status'));
export const getChanges = (sheetId: string) => requestJson<{ changes: Changes | null }>(aiPath(sheetId, 'away'));
export const explainChanges = (sheetId: string, { editors, counts, items }: Changes) => requestJson<{ recap: string }>(aiPath(sheetId, 'recap'), 'POST', { editors, counts, items });
/** The GitHub repository a prompt mentions; the server decides what is valid. */
export const githubLink = (prompt: string) => prompt.match(/(?<![\w.@/-])(?:https?:\/\/)?(?:www\.)?github\.com\/[\w-]+\/[\w.-]+(?:\/[^\s?#"'<>()[\]]*)?/i)?.[0].slice(0, 300);
export const requestDesign = (sheetId: string, prompt: string, history: Turn[], current: Design | null, repository?: string) => requestJson<Design>(aiPath(sheetId, 'design'), 'POST', { prompt, history, current_design: current, ...(repository ? { repository } : {}) });
export const requestSummary = (sheetId: string, picture: string | null) => requestJson<Summary>(aiPath(sheetId, 'summary'), 'POST', { picture });
export const requestTidy = (sheetId: string, noteIds: string[], headings: string[]) => requestJson<{ groups: { heading: string; ids: string[] }[] }>(aiPath(sheetId, 'tidy'), 'POST', { note_ids: noteIds, headings });

export async function streamText(sheetId: string, action: TextAction, text: string, language: string, onText: (value: string) => void, signal: AbortSignal): Promise<string> {
  const response = await fetch(`${API}${aiPath(sheetId, 'text')}`, {
    method: 'POST', credentials: 'include', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, text, language })
  });
  if (!response.ok || !response.body) {
    const result = await response.json().catch(() => ({}));
    throw new Error(typeof result.detail === 'string' ? result.detail : `Request failed (${response.status})`);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '', value = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error('The connection was interrupted. Try again.');
    buffer += chunk.value;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line) continue;
      const message = JSON.parse(line) as { delta?: string; done?: boolean; error?: string };
      if (message.error) throw new Error(message.error);
      if (message.done) return value.trim();
      value += message.delta ?? '';
      onText(value);
    }
  }
}

let measuring: CanvasRenderingContext2D | null = null;
function textWidth(value: string, size: number): number {
  measuring ??= document.createElement('canvas').getContext('2d');
  if (!measuring) return value.length * size * .55;
  measuring.font = `${size}px system-ui`;
  return measuring.measureText(value).width;
}
/** Wrap at words so the canvas and the inline editor break lines in the same places. */
function wrap(text: string, width: number, size: number): string[] {
  const fits = (value: string) => textWidth(value, size) <= width;
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (let word of paragraph.split(' ')) {
      if (fits(line ? `${line} ${word}` : word)) { line = line ? `${line} ${word}` : word; continue; }
      if (line) lines.push(line);
      while (!fits(word) && word.length > 1) {
        let end = word.length - 1;
        while (end > 1 && !fits(word.slice(0, end))) end--;
        lines.push(word.slice(0, end));
        word = word.slice(end);
      }
      line = word;
    }
    lines.push(line);
  }
  return lines;
}

function newIds() {
  // Elements are painted in ID order, so numbering keeps boxes above the lines behind them.
  const stamp = Date.now().toString(36);
  let index = 0;
  return () => `${stamp}-${String(index++).padStart(4, '0')}-${crypto.randomUUID()}`;
}

function textSpec(id: string, value: string, x: number, y: number, w: number, options: { size: number; fill?: string; border?: string; role?: string; color?: string }): Spec {
  const padding = options.fill && options.role !== 'label' ? 12 : 5;
  const lines = wrap(value, w - padding * 2 - 8, options.size);
  return {
    id, kind: 'text', text: lines.join('\n'), color: options.color ?? INK, fontSize: options.size, fill: options.fill, border: options.border, role: options.role,
    frame: { x, y, w, h: Math.ceil(lines.length * options.size * 28 / 22) + padding * 2 }
  };
}

const overlaps = (a: Frame, b: Frame, gap = 0) => a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;

/** Shift specs so they start at `preferred` if that space is free, otherwise below everything else. */
function place(elements: Elements, frames: Frame[], ignored: Set<string>, preferred?: { x: number; y: number }): { x: number; y: number } {
  if (!frames.length) return { x: 0, y: 0 };
  const left = Math.min(...frames.map(f => f.x)), top = Math.min(...frames.map(f => f.y));
  const right = Math.max(...frames.map(f => f.x + f.w));
  const others = entries(elements).filter(([id]) => !ignored.has(id)).map(([, element]) => bounds(element));
  if (preferred) {
    const dx = Math.max(0, Math.min(preferred.x, WIDTH - MARGIN - (right - left))) - left, dy = Math.max(MARGIN, preferred.y) - top;
    if (!frames.some(f => others.some(other => overlaps({ ...f, x: f.x + dx, y: f.y + dy }, other, 12)))) return { x: dx, y: dy };
  }
  const bottom = others.length ? Math.max(...others.map(other => other.y + other.h)) + 60 : MARGIN;
  return { x: 0, y: Math.max(MARGIN, bottom) - top };
}

function layoutDiagram(design: Design): Spec[] {
  const id = newIds(), nodeWidth = 250, slotWidth = 10, gapY = 110, perRow = 5, maxSlots = 10;
  type Node = Design['nodes'][number];
  type Cell = { key: string; node?: Node; near: string[] };
  const rows: Cell[][] = [], rowOf = new Map<string, number>();
  for (const layer of [...new Set(design.nodes.map(node => node.layer))].sort((a, b) => a - b)) {
    const members = design.nodes.filter(node => node.layer === layer);
    for (let i = 0; i < members.length; i += perRow) {
      for (const node of members.slice(i, i + perRow)) rowOf.set(node.id, rows.length);
      rows.push(members.slice(i, i + perRow).map(node => ({ key: node.id, node, near: [] })));
    }
  }
  // An arrow that skips rows gets its own narrow slot in each one, so it never runs behind a box.
  const paths = design.edges.map((edge, index) => {
    const down = rowOf.get(edge.source)! <= rowOf.get(edge.target)!;
    const [upper, lower] = down ? [edge.source, edge.target] : [edge.target, edge.source];
    const slots: string[] = [];
    let previous = upper;
    for (let row = rowOf.get(upper)! + 1; row < rowOf.get(lower)!; row++) {
      if (rows[row].filter(cell => !cell.node).length >= maxSlots) continue;
      const key = `slot ${index} ${row}`;
      rows[row].push({ key, near: [previous] });
      slots.push(key);
      previous = key;
    }
    rows[rowOf.get(lower)!].find(cell => cell.key === lower)!.near.push(previous);
    return { edge, down, upper, lower, slots };
  });

  const boxes = new Map<string, Frame>(), nodes: Spec[] = [];
  const title = design.title ? textSpec('', design.title, MARGIN, 0, WIDTH - MARGIN * 2, { size: 30, role: 'title' }) : null;
  const center = (f: Frame) => f.x + f.w / 2;
  let y = title ? title.frame.h + 24 : 0;
  for (const row of rows) {
    // Order each row by where its neighbours above sit, which avoids most crossings.
    const pull = new Map(row.map((cell, index) => {
      const xs = cell.near.flatMap(key => { const box = boxes.get(key); return box ? [center(box)] : []; });
      return [cell.key, xs.length ? xs.reduce((sum, x) => sum + x, 0) / xs.length : (index + .5) * WIDTH / row.length];
    }));
    const sorted = [...row].sort((a, b) => pull.get(a.key)! - pull.get(b.key)!);
    const used = sorted.reduce((sum, cell) => sum + (cell.node ? nodeWidth : slotWidth), 0);
    const gap = Math.min(60, (WIDTH - MARGIN * 2 - used) / Math.max(1, sorted.length - 1));
    let x = (WIDTH - used - gap * (sorted.length - 1)) / 2;
    const placed: Frame[] = [];
    for (const { key, node } of sorted) {
      let box: Frame = { x, y, w: slotWidth, h: 1 };
      if (node) {
        const [fill, border] = NODE_COLORS[node.kind], label = node.label.toUpperCase();
        const spec = textSpec('', node.detail ? `${label}\n${node.detail}` : label, x, y, nodeWidth, { size: 18, fill, border, role: 'node' });
        nodes.push(spec);
        box = spec.frame;
      }
      boxes.set(key, box);
      placed.push(box);
      x += box.w + gap;
    }
    const height = Math.max(...placed.map(box => box.h));
    for (const box of placed) box.h = height;
    y += height + gapY;
  }

  const lines: Spec[] = [], labels: Spec[] = [];
  const connect = (start: Point, end: Point, arrow: boolean) => {
    const forward = start.x <= end.x, [first, last] = forward ? [start, end] : [end, start];
    lines.push({
      id: '', kind: 'line', color: '#64748b', role: 'edge', reverse: last.y < first.y, arrow: arrow ? forward ? 'end' : 'start' : undefined,
      frame: { x: first.x, y: Math.min(first.y, last.y), w: Math.max(.01, last.x - first.x), h: Math.max(.01, Math.abs(last.y - first.y)) }
    });
  };
  const lean = (from: Frame, to: Frame) => center(from) + Math.max(-from.w * .35, Math.min(from.w * .35, (center(to) - center(from)) * .25));
  for (const { edge, down, upper, lower, slots } of paths) {
    const a = boxes.get(upper)!, b = boxes.get(lower)!;
    if (rowOf.get(upper) === rowOf.get(lower)) {
      const forward = a.x < b.x;
      connect({ x: forward ? a.x + a.w : a.x, y: a.y + a.h / 2 }, { x: forward ? b.x : b.x + b.w, y: b.y + b.h / 2 }, true);
      continue;
    }
    const stops = slots.map(key => boxes.get(key)!);
    const way: Point[] = [
      { x: lean(a, stops[0] ?? b), y: a.y + a.h },
      ...stops.flatMap(slot => [{ x: center(slot), y: slot.y }, { x: center(slot), y: slot.y + slot.h }]),
      { x: lean(b, stops[stops.length - 1] ?? a), y: b.y }
    ];
    if (!down) way.reverse();
    for (let i = 1; i < way.length; i++) connect(way[i - 1], way[i], i === way.length - 1);
    if (!edge.label) continue;
    // Label the first or last stretch, whichever is less shared, wherever there is room.
    const fanOut = design.edges.filter(item => item.source === edge.source).length, fanIn = design.edges.filter(item => item.target === edge.target).length;
    const nearEnd = fanOut > fanIn, [from, to] = nearEnd ? way.slice(-2) : way;
    const width = textWidth(edge.label, 14) + 20, length = Math.abs(to.y - from.y) || 1;
    for (const offset of [55, 32, 78]) {
      const t = Math.min(1, nearEnd ? 1 - offset / length : offset / length);
      const label = textSpec('', edge.label, from.x + (to.x - from.x) * t - width / 2, from.y + (to.y - from.y) * t - 14, width, { size: 14, fill: '#ffffff', role: 'label', color: '#475569' });
      if (labels.some(other => overlaps(other.frame, label.frame, 2)) || nodes.some(node => overlaps(node.frame, label.frame))) continue;
      labels.push(label);
      break;
    }
  }
  return [...(title ? [title] : []), ...lines, ...nodes, ...labels].map(spec => ({ ...spec, id: id() }));
}

function layoutSections(title: string, sections: Design['sections']): Spec[] {
  const id = newIds(), gap = 40;
  const columns = sections.length === 4 ? 2 : Math.min(3, sections.length);
  const width = Math.min(620, (WIDTH - MARGIN * 2 - gap * (columns - 1)) / columns);
  const specs: Spec[] = [];
  let y = 0;
  if (title) {
    specs.push(textSpec(id(), title, MARGIN, 0, WIDTH - MARGIN * 2, { size: 30, role: 'title' }));
    y = specs[0].frame.h + 20;
  }
  for (let start = 0; start < sections.length; start += columns) {
    let bottom = y;
    sections.slice(start, start + columns).forEach((section, column) => {
      const x = MARGIN + column * (width + gap);
      let cursor = y;
      const add = (spec: Spec, space: number) => { specs.push(spec); cursor += spec.frame.h + space; };
      add(textSpec(id(), section.title, x, cursor, width, { size: 24, role: 'heading' }), 8);
      for (const item of section.items) add(textSpec(id(), item, x, cursor, width, { size: 18, fill: NOTE_COLORS[(start + column) % NOTE_COLORS.length] }), 12);
      bottom = Math.max(bottom, cursor);
    });
    y = bottom + 30;
  }
  return specs;
}

const shifted = (f: Frame, by: { x: number; y: number }): Frame => ({ ...f, x: f.x + by.x, y: f.y + by.y });

/** `replaced` lists the kept version this design updates, if it can safely be replaced. */
export function proposeDesign(elements: Elements, design: Design, lineage: string, replaced: string[]): Proposal {
  const specs = design.layout === 'diagram' ? layoutDiagram(design) : layoutSections(design.title, design.sections);
  if (design.layout === 'diagram' && design.sections.length) {
    // Explanations of a repository go below its diagram.
    const below = Math.max(...specs.map(spec => spec.frame.y + spec.frame.h)) + 70;
    specs.push(...layoutSections('', design.sections).map(spec => ({ ...spec, frame: shifted(spec.frame, { x: 0, y: below }) })));
  }
  const old = replaced.flatMap(id => { const element = elements.get(id); return element instanceof Y.Map ? [bounds(element)] : []; });
  const start = Math.min(...specs.map(spec => spec.frame.x));
  const by = place(elements, specs.map(spec => spec.frame), new Set(replaced), old.length ? { x: start, y: Math.min(...old.map(f => f.y)) } : undefined);
  return { title: design.title || 'New board', lineage, adds: specs.map(spec => ({ ...spec, frame: shifted(spec.frame, by) })), moves: [], removes: replaced };
}

export function summaryText(summary: Summary): string {
  const list = (title: string, items: string[]) => items.length ? `\n\n${title}\n${items.map(item => `• ${item}`).join('\n')}` : '';
  return summary.summary + list('Key points', summary.key_points) + list('Decisions', summary.decisions) +
    list('Action items', summary.action_items.map(item => item.owner ? `${item.task} (${item.owner})` : item.task));
}

export function proposeSummary(elements: Elements, summary: Summary): Proposal {
  const sections = [
    { title: 'Key points', items: summary.key_points },
    { title: 'Decisions', items: summary.decisions },
    { title: 'Action items', items: summary.action_items.map(item => item.owner ? `${item.task} (${item.owner})` : item.task) }
  ].filter(section => section.items.length);
  const specs = layoutSections('Board summary', [{ title: 'In short', items: [summary.summary] }, ...sections]);
  const by = place(elements, specs.map(spec => spec.frame), new Set());
  return { title: 'Board summary', adds: specs.map(spec => ({ ...spec, frame: shifted(spec.frame, by) })), moves: [], removes: [] };
}

/** Free-standing notes: not part of a generated diagram, and not a caption on a drawn shape. */
export function looseNotes(elements: Elements): { notes: string[]; headings: { id: string; text: string }[] } {
  const all = entries(elements);
  const shapes = all.filter(([, element]) => ['rect', 'ellipse', 'image'].includes(String(element.get('kind')))).map(([, element]) => bounds(element));
  const notes: string[] = [], headings: { id: string; text: string }[] = [];
  for (const [id, element] of all) {
    const text = element.get('text');
    if (element.get('kind') !== 'text' || !(text instanceof Y.Text) || !text.toString().trim()) continue;
    if (element.get('role') === 'heading') { headings.push({ id, text: text.toString() }); continue; }
    if (element.get('role')) continue;
    const box = frame(element);
    if (!shapes.some(shape => overlaps(shape, box))) notes.push(id);
  }
  return { notes, headings };
}

export function proposeTidy(elements: Elements, groups: { heading: string; ids: string[] }[], headings: string[]): Proposal {
  const id = newIds(), gap = 40, adds: Spec[] = [], moves: Proposal['moves'] = [];
  const current = new Map(groups.flatMap(group => group.ids).flatMap(noteId => {
    const element = elements.get(noteId);
    return element instanceof Y.Map ? [[noteId, frame(element)] as const] : [];
  }));
  let x = MARGIN, y = 0, bottom = 0;
  for (const group of groups) {
    const members = group.ids.filter(noteId => current.has(noteId));
    if (!members.length) continue;
    const width = Math.max(260, ...members.map(noteId => current.get(noteId)!.w));
    if (x > MARGIN && x + width > WIDTH - MARGIN) { x = MARGIN; y = bottom + 40; }
    const heading = textSpec(id(), group.heading, x, y, width, { size: 24, role: 'heading' });
    adds.push(heading);
    let cursor = y + heading.frame.h + 10;
    for (const noteId of members) {
      const f = current.get(noteId)!;
      moves.push({ id: noteId, frame: { ...f, x, y: cursor } });
      cursor += f.h + 14;
    }
    bottom = Math.max(bottom, cursor);
    x += width + gap;
  }
  const old = [...current.values()];
  const ignored = new Set([...current.keys(), ...headings]);
  const by = place(elements, [...adds, ...moves].map(item => item.frame), ignored, old.length ? { x: MARGIN, y: Math.min(...old.map(f => f.y)) } : undefined);
  return {
    title: 'Tidied notes', removes: headings,
    adds: adds.map(spec => ({ ...spec, frame: shifted(spec.frame, by) })),
    moves: moves.map(move => ({ ...move, frame: shifted(move.frame, by) }))
  };
}

function build(spec: Spec): ElementMap {
  const element = new Y.Map<unknown>();
  const { id: _id, text, ...attributes } = spec;
  for (const [key, value] of Object.entries(attributes)) if (value !== undefined) element.set(key, value);
  if (spec.kind === 'text') element.set('text', new Y.Text(text ?? ''));
  return element;
}

/** A local-only document holding the proposed elements, so the board can paint them like real ones. */
export function draftElements(elements: Elements, proposal: Proposal): { draft: Y.Doc; map: Elements } {
  const draft = new Y.Doc();
  const map = draft.getMap<ElementMap>('elements') as Elements;
  draft.transact(() => {
    for (const { id, frame: next } of proposal.moves) {
      const original = elements.get(id);
      if (!(original instanceof Y.Map)) continue;
      const copy = original.clone() as ElementMap;
      copy.set('frame', next);
      map.set(id, copy);
    }
    for (const spec of proposal.adds) map.set(spec.id, build(spec));
  });
  return { draft, map };
}

export function applyProposal(doc: Y.Doc, elements: Elements, proposal: Proposal) {
  doc.transact(() => {
    for (const id of proposal.removes) elements.delete(id);
    for (const { id, frame: next } of proposal.moves) {
      const element = elements.get(id);
      if (element instanceof Y.Map) element.set('frame', next);
    }
    for (const spec of proposal.adds) elements.set(spec.id, build(spec));
  }, LOCAL);
}

/** Detects whether anyone changed an element, so an update never overwrites manual work. */
export function signature(elements: Elements, id: string): string | null {
  const element = elements.get(id);
  return element instanceof Y.Map ? JSON.stringify([frame(element), element.get('color'), String(element.get('text') ?? '')]) : null;
}
