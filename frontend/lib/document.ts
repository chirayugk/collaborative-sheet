import * as Y from 'yjs';

export type Kind = 'pen' | 'rect' | 'ellipse' | 'line' | 'text' | 'image';
export type Frame = { x: number; y: number; w: number; h: number };
export type Point = { x: number; y: number };
export type ElementMap = Y.Map<unknown>;
export type Elements = Y.Map<ElementMap>;
export const LOCAL = 'local';

export function frame(element: ElementMap): Frame {
  const value = element.get('frame') as Frame;
  if (!value || ![value.x, value.y, value.w, value.h].every(Number.isFinite)) return { x: 0, y: 0, w: 1, h: 1 };
  return { x: Math.max(-10000, Math.min(10000, value.x)), y: Math.max(-10000, Math.min(10000, value.y)), w: Math.max(0.01, Math.min(10000, value.w)), h: Math.max(0.01, Math.min(10000, value.h)) };
}
export function points(element: ElementMap): Point[] {
  const value = element.get('points');
  if (!(value instanceof Y.Array)) return [];
  return value.toArray().slice(0, 2048).filter((p): p is Point => !!p && Number.isFinite(p.x) && Number.isFinite(p.y) && Math.abs(p.x) <= 10000 && Math.abs(p.y) <= 10000);
}
export function bounds(element: ElementMap): Frame {
  const f = frame(element);
  if (element.get('kind') !== 'pen') return f;
  const ps = points(element);
  if (!ps.length) return { x: f.x, y: f.y, w: 1, h: 1 };
  const xs = ps.map(p => p.x * f.w + f.x), ys = ps.map(p => p.y * f.h + f.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(1, Math.max(...xs) - x), h: Math.max(1, Math.max(...ys) - y) };
}
export function entries(elements: Elements): [string, ElementMap][] {
  return Array.from(elements.entries()).filter((entry): entry is [string, ElementMap] => entry[1] instanceof Y.Map).sort(([a], [b]) => a.localeCompare(b)).slice(0, 1000);
}
export function addElement(doc: Y.Doc, elements: Elements, kind: Kind, p: Point, color: string): string {
  const id = `${Date.now().toString(36)}-${crypto.randomUUID()}`;
  doc.transact(() => {
    const element = new Y.Map<unknown>();
    element.set('kind', kind);
    element.set('color', color);
    element.set('frame', { x: p.x, y: p.y, w: kind === 'text' ? 260 : 1, h: kind === 'text' ? 120 : 1 });
    if (kind === 'text') element.set('text', new Y.Text(''));
    if (kind === 'pen') {
      const ps = new Y.Array<Point>();
      ps.push([{ x: 0, y: 0 }]);
      element.set('points', ps);
    }
    elements.set(id, element);
  }, LOCAL);
  return id;
}

export function addImageElement(doc: Y.Doc, elements: Elements, p: Point, imageId: string, width: number, height: number): string {
  const id = `${Date.now().toString(36)}-${crypto.randomUUID()}`;
  doc.transact(() => {
    const element = new Y.Map<unknown>();
    element.set('kind', 'image');
    element.set('imageId', imageId);
    element.set('frame', { x: p.x, y: p.y, w: width, h: height });
    elements.set(id, element);
  }, LOCAL);
  return id;
}

const HEX = /^#[0-9a-f]{6}$/i;
/** Optional text styling. Boxes without it keep the original plain 22px look. */
export function textStyle(element: ElementMap): { size: number; line: number; padding: number; fill: string | null; border: string | null } {
  const size = element.get('fontSize'), fill = element.get('fill'), border = element.get('border');
  const safeSize = typeof size === 'number' && size >= 10 && size <= 60 ? size : 22;
  const safeFill = typeof fill === 'string' && HEX.test(fill) ? fill : null;
  return {
    size: safeSize, line: safeSize * 28 / 22, padding: safeFill && element.get('role') !== 'label' ? 12 : 5,
    fill: safeFill, border: typeof border === 'string' && HEX.test(border) ? border : null
  };
}
