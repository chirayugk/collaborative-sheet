'use client';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import * as Y from 'yjs';
import AiPanel from './AiPanel';
import TextEditor from './TextEditor';
import TextTools from './TextTools';
import { applyProposal, draftElements, signature, type Proposal } from '../lib/ai';
import { API, uploadImageAsset } from '../lib/api';
import { addElement, addImageElement, bounds, entries, frame, points, textStyle, LOCAL, type Elements, type ElementMap, type Frame, type Kind, type Point } from '../lib/document';
import type { Activity, ActivityUpdate } from '../lib/provider';

export type RemoteActivity = Activity & { name: string; color: string };
type Tool = 'select' | 'eraser' | Exclude<Kind, 'image'>;
type Gesture = { id: string; mode: 'move' | 'resize' | 'rotate' | 'create' | 'pen'; start: Point; initial: Frame; box: Frame; startAngle?: number; initialRotation?: number };
const tools: [Tool, string][] = [['select', 'Select'], ['text', 'Text'], ['pen', 'Pen'], ['eraser', 'Eraser'], ['rect', 'Rectangle'], ['ellipse', 'Circle'], ['line', 'Line']];
const WIDTH = 1600, HEIGHT = 1000;
const HEIGHT_STEP = 1000;
const MAX_IMAGE_SIZE = 2 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp'];
const ROTATION_HANDLE_OFFSET = 24;
const TYPING_IDLE_MS = 2500;

function rotation(element: ElementMap): number {
  const value = element.get('rotation');
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function imageLocalPoint(p: Point, f: Frame, angle: number): Point {
  const dx = p.x - f.x - f.w / 2, dy = p.y - f.y - f.h / 2;
  return { x: dx * Math.cos(angle) + dy * Math.sin(angle), y: -dx * Math.sin(angle) + dy * Math.cos(angle) };
}

function imageRotationHandle(f: Frame, angle: number): Point {
  const distance = -f.h / 2 - ROTATION_HANDLE_OFFSET;
  return { x: f.x + f.w / 2 - distance * Math.sin(angle), y: f.y + f.h / 2 + distance * Math.cos(angle) };
}

function textFrameFor(value: string, current: Frame, context: CanvasRenderingContext2D, canvasHeight: number, style: ReturnType<typeof textStyle>): Frame {
  context.font = `${style.size}px system-ui`;
  if (style.fill || style.size !== 22) {
    // Styled boxes keep their width and only grow or shrink in height.
    const inner = Math.max(1, current.w - style.padding * 2 - 6);
    const count = value.split('\n').reduce((total, line) => total + Math.max(1, Math.ceil(context.measureText(line).width / inner)), 0);
    return { ...current, h: Math.ceil(count * style.line) + style.padding * 2 };
  }
  const maxWidth = Math.max(40, Math.min(800, WIDTH - current.x - 8));
  const lines = value.split('\n');
  const widest = lines.reduce((width, line) => Math.max(width, context.measureText(line).width), 0);
  const width = Math.min(maxWidth, Math.max(120, widest + 16));
  const rows = lines.reduce((count, line) => count + Math.max(1, Math.ceil(context.measureText(line).width / Math.max(1, width - 16))), 0);
  return { ...current, w: width, h: Math.min(Math.max(canvasHeight - current.y, 40), Math.max(60, rows * 28 + 12)) };
}

export default function Board({ doc, sheetId, header, activities, onActivity, ai = null }: { doc: Y.Doc; sheetId: string; header: ReactNode; ai?: { remaining: number } | null; activities: RemoteActivity[]; onActivity: (activity: ActivityUpdate) => void }) {
  const elements = doc.getMap<ElementMap>('elements') as Elements;
  const canvas = useRef<HTMLCanvasElement>(null);
  const imageCache = useRef(new Map<string, HTMLImageElement>());
  const imageInput = useRef<HTMLInputElement>(null);
  const restoreInput = useRef<HTMLInputElement>(null);
  const colorInput = useRef<HTMLInputElement>(null);
  const shortcutsHelp = useRef<HTMLDetailsElement>(null);
  const [tool, setTool] = useState<Tool>('select');
  const [canvasHeight, setCanvasHeight] = useState(HEIGHT);
  const [color, setColor] = useState('#18243a');
  const [selected, setSelected] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [imageError, setImageError] = useState('');
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [draft, setDraft] = useState<Elements | null>(null);
  const kept = useRef<{ lineage: string; signatures: Map<string, string | null> } | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const undo = useRef<Y.UndoManager | null>(null);
  const pointer = useRef<number | null>(null);
  const canvasHeightRef = useRef(HEIGHT);
  const lastPointer = useRef<Point>({ x: WIDTH / 2, y: HEIGHT / 2 });
  const activityTarget = useRef<string | null>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => stopTyping(), []);

  useEffect(() => {
    const manager = new Y.UndoManager(elements, { trackedOrigins: new Set([LOCAL]), captureTimeout: 300 });
    undo.current = manager;
    return () => { manager.destroy(); undo.current = null; };
  }, [elements]);

  useEffect(() => {
    const shell = canvas.current?.parentElement;
    if (!shell) return;
    const updateHeight = () => {
      const width = shell.clientWidth;
      if (!width) return;
      const visibleHeight = Math.ceil(window.innerHeight * WIDTH / width / HEIGHT_STEP) * HEIGHT_STEP;
      canvasHeightRef.current = Math.max(canvasHeightRef.current, visibleHeight);
      setCanvasHeight(canvasHeightRef.current);
    };
    updateHeight();
    window.addEventListener('resize', updateHeight);
    return () => window.removeEventListener('resize', updateHeight);
  }, []);

  useEffect(() => {
    const extendCanvas = () => {
      const bounds = canvas.current?.getBoundingClientRect();
      if (!bounds || window.scrollY <= 0 || bounds.bottom > window.innerHeight + 100) return;
      const width = canvas.current?.clientWidth ?? 0;
      const pageHeight = width ? Math.ceil(window.innerHeight * WIDTH / width / HEIGHT_STEP) * HEIGHT_STEP : HEIGHT_STEP;
      canvasHeightRef.current += Math.max(HEIGHT_STEP, pageHeight);
      setCanvasHeight(canvasHeightRef.current);
    };
    window.addEventListener('scroll', extendCanvas, { passive: true });
    return () => window.removeEventListener('scroll', extendCanvas);
  }, []);

  useEffect(() => {
    let scheduled = 0;
    const repaint = () => {
      if (!scheduled) scheduled = requestAnimationFrame(() => { scheduled = 0; setVersion(v => v + 1); });
    };
    elements.observeDeep(repaint);
    return () => { elements.unobserveDeep(repaint); cancelAnimationFrame(scheduled); };
  }, [elements]);

  useEffect(() => {
    if (!proposal) { setDraft(null); return; }
    const built = draftElements(elements, proposal);
    setDraft(built.map);
    return () => built.draft.destroy();
  }, [elements, proposal]);

  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, WIDTH, canvasHeight);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, WIDTH, canvasHeight);
    // The draft shows the board as it would look, so what it moves or replaces is left out.
    const hidden = new Set(draft && proposal ? [...proposal.removes, ...proposal.moves.map(move => move.id)] : []);
    const layers: [string, ElementMap, boolean][] = entries(elements).filter(([id]) => !hidden.has(id)).map(([id, element]) => [id, element, false]);
    if (draft) layers.push(...entries(draft).map(([id, element]): [string, ElementMap, boolean] => [id, element, true]));
    for (const [id, element, isDraft] of layers) {
      const f = frame(element), kind = element.get('kind');
      const supplied = element.get('color');
      const ink = typeof supplied === 'string' && /^#[0-9a-f]{6}$/i.test(supplied) ? supplied : '#18243a';
      ctx.save();
      ctx.strokeStyle = ink;
      ctx.fillStyle = ink;
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      if (kind === 'pen') {
        const ps = points(element);
        ps.forEach((p, index) => { if (!index) ctx.moveTo(f.x + p.x * f.w, f.y + p.y * f.h); else ctx.lineTo(f.x + p.x * f.w, f.y + p.y * f.h); });
        if (ps.length === 1) { ctx.moveTo(f.x, f.y); ctx.lineTo(f.x + 0.1, f.y + 0.1); }
        ctx.stroke();
      } else if (kind === 'rect') {
        ctx.strokeRect(f.x, f.y, f.w, f.h);
      } else if (kind === 'ellipse') {
        ctx.ellipse(f.x + f.w / 2, f.y + f.h / 2, f.w / 2, f.h / 2, 0, 0, Math.PI * 2);
        ctx.stroke();
      } else if (kind === 'line') {
        const reverse = element.get('reverse') === true;
        ctx.moveTo(f.x, reverse ? f.y + f.h : f.y);
        ctx.lineTo(f.x + f.w, reverse ? f.y : f.y + f.h);
        ctx.stroke();
        const arrow = element.get('arrow');
        if (arrow === 'start' || arrow === 'end') {
          const left = { x: f.x, y: reverse ? f.y + f.h : f.y }, right = { x: f.x + f.w, y: reverse ? f.y : f.y + f.h };
          const [tail, tip] = arrow === 'end' ? [left, right] : [right, left];
          const angle = Math.atan2(tip.y - tail.y, tip.x - tail.x);
          ctx.beginPath();
          ctx.moveTo(tip.x - 14 * Math.cos(angle - .45), tip.y - 14 * Math.sin(angle - .45));
          ctx.lineTo(tip.x, tip.y);
          ctx.lineTo(tip.x - 14 * Math.cos(angle + .45), tip.y - 14 * Math.sin(angle + .45));
          ctx.stroke();
        }
      } else if (kind === 'image') {
        const imageId = element.get('imageId');
        if (typeof imageId === 'string' && /^[a-f0-9]{32}$/.test(imageId)) {
          let image = imageCache.current.get(imageId);
          if (!image) {
            image = new window.Image();
            image.crossOrigin = 'use-credentials';
            image.onload = () => { setImageError(''); setVersion(v => v + 1); };
            image.onerror = () => setImageError('An image could not be loaded. Check your connection and reopen the sheet.');
            imageCache.current.set(imageId, image);
            image.src = `${API}/api/sheets/${sheetId}/images/${imageId}`;
          }
          if (image.complete && image.naturalWidth > 0) {
            ctx.translate(f.x + f.w / 2, f.y + f.h / 2);
            ctx.rotate(rotation(element));
            ctx.drawImage(image, -f.w / 2, -f.h / 2, f.w, f.h);
          }
        }
      } else if (kind === 'text') {
        const style = textStyle(element);
        if (style.fill) { ctx.fillStyle = style.fill; ctx.fillRect(f.x, f.y, f.w, f.h); }
        if (style.border) { ctx.strokeStyle = style.border; ctx.lineWidth = 2; ctx.strokeRect(f.x, f.y, f.w, f.h); }
        ctx.fillStyle = ink;
        if (id !== selected || isDraft) {
          ctx.beginPath(); ctx.rect(f.x, f.y, f.w, f.h); ctx.clip();
          ctx.font = `${style.size}px system-ui`;
          ctx.textBaseline = 'top';
          const text = element.get('text');
          const value = text instanceof Y.Text ? text.toString().slice(0, 20000) : '';
          let y = f.y + style.padding;
          for (const line of (value || 'Select to edit text').split('\n')) {
            let buffer = '';
            for (const char of line) {
              if (buffer && ctx.measureText(buffer + char).width > f.w - style.padding * 2) { ctx.fillText(buffer, f.x + style.padding, y); y += style.line; buffer = ''; }
              buffer += char;
              if (y > f.y + f.h) break;
            }
            ctx.fillText(buffer, f.x + style.padding, y); y += style.line;
            if (y > f.y + f.h) break;
          }
        }
      }
      ctx.restore();
      if (id === selected && !isDraft) {
        const b = bounds(element);
        ctx.save(); ctx.strokeStyle = '#2563eb'; ctx.fillStyle = '#2563eb'; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
        if (kind === 'image') {
          const angle = rotation(element);
          ctx.translate(b.x + b.w / 2, b.y + b.h / 2);
          ctx.rotate(angle);
          ctx.strokeRect(-b.w / 2 - 4, -b.h / 2 - 4, b.w + 8, b.h + 8);
          ctx.setLineDash([]);
          ctx.fillRect(b.w / 2 - 6, b.h / 2 - 6, 12, 12);
          ctx.beginPath();
          ctx.moveTo(0, -b.h / 2 - 4);
          ctx.lineTo(0, -b.h / 2 - ROTATION_HANDLE_OFFSET);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(0, -b.h / 2 - ROTATION_HANDLE_OFFSET, 7, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.strokeRect(b.x - 4, b.y - 4, b.w + 8, b.h + 8);
          ctx.setLineDash([]);
          ctx.fillRect(b.x + b.w - 6, b.y + b.h - 6, 12, 12);
        }
        ctx.restore();
      }
    }
  }, [elements, selected, version, sheetId, canvasHeight, draft, proposal]);

  function position(event: React.PointerEvent<HTMLCanvasElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: Math.max(0, Math.min(WIDTH, (event.clientX - rect.left) * WIDTH / rect.width)), y: Math.max(0, Math.min(canvasHeight, (event.clientY - rect.top) * canvasHeight / rect.height)) };
  }
  function hit(p: Point): string | null {
    for (const [id, element] of entries(elements).reverse()) {
      const b = bounds(element);
      if (element.get('kind') === 'image') {
        const local = imageLocalPoint(p, b, rotation(element));
        if (Math.abs(local.x) <= b.w / 2 + 8 && Math.abs(local.y) <= b.h / 2 + 8) return id;
        continue;
      }
      if (p.x >= b.x - 8 && p.x <= b.x + b.w + 8 && p.y >= b.y - 8 && p.y <= b.y + b.h + 8) return id;
    }
    return null;
  }
  function reportActivity(p: Point, id: string | null, action: ActivityUpdate['action']) {
    activityTarget.current = id;
    const element = id ? elements.get(id) : undefined;
    const kind = element instanceof Y.Map ? element.get('kind') : undefined;
    const label: ActivityUpdate['label'] = kind === 'text' ? 'Text box' : kind === 'image' ? 'Image' : kind === 'pen' ? 'Drawing' : kind ? 'Shape' : 'Canvas';
    onActivity({ x: p.x, y: Math.min(p.y, HEIGHT), selected: id, label, action });
  }
  function stopTyping() {
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = null;
  }
  function reportTyping(id: string | null) {
    stopTyping();
    reportActivity(lastPointer.current, id, 'editing');
    typingTimer.current = setTimeout(() => {
      typingTimer.current = null;
      reportActivity(lastPointer.current, id, 'viewing');
    }, TYPING_IDLE_MS);
  }
  function erase(p: Point) {
    const id = hit(p);
    if (id) doc.transact(() => elements.delete(id), LOCAL);
  }
  function propose(next: Proposal) {
    if (elements.size + next.adds.length - next.removes.length > 1000) { window.alert('This MVP is limited to 1,000 elements per sheet.'); return; }
    setSelected(null);
    setTool('select');
    setProposal(next);
    // On small screens the panel would cover the draft it just made.
    if (window.innerWidth < 1000) setAssistantOpen(false);
    const frames = [...next.adds, ...next.moves].map(item => item.frame);
    if (!frames.length) return;
    const bottom = Math.max(...frames.map(f => f.y + f.h));
    canvasHeightRef.current = Math.max(canvasHeightRef.current, Math.ceil((bottom + 100) / HEIGHT_STEP) * HEIGHT_STEP);
    setCanvasHeight(canvasHeightRef.current);
    const top = Math.min(...frames.map(f => f.y));
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const rect = canvas.current?.getBoundingClientRect();
      const controls = document.querySelector('.sheet-controls')?.clientHeight ?? 0;
      if (rect) window.scrollTo({ top: window.scrollY + rect.top + top * rect.width / WIDTH - controls - 24, behavior: 'smooth' });
    }));
  }
  function keepProposal() {
    if (!proposal) return;
    undo.current?.stopCapturing();
    applyProposal(doc, elements, proposal);
    undo.current?.stopCapturing();
    if (proposal.lineage) kept.current = { lineage: proposal.lineage, signatures: new Map(proposal.adds.map(({ id }) => [id, signature(elements, id)])) };
    setProposal(null);
  }
  // A kept design is only replaced by its update if nobody has touched it since.
  function replaceable(lineage: string): string[] {
    const last = kept.current;
    if (last?.lineage !== lineage) return [];
    const ids = [...last.signatures.keys()];
    return ids.every(id => signature(elements, id) !== null && signature(elements, id) === last.signatures.get(id)) ? ids : [];
  }
  /** A small JPEG of the used part of the board, so summaries can include drawings and images. */
  function boardPicture(): string | null {
    const source = canvas.current;
    const boxes = entries(elements).map(([, element]) => bounds(element));
    if (!source || !boxes.length) return null;
    const x = Math.max(0, Math.min(...boxes.map(b => b.x)) - 20), y = Math.max(0, Math.min(...boxes.map(b => b.y)) - 20);
    const w = Math.min(WIDTH, Math.max(...boxes.map(b => b.x + b.w)) + 20) - x, h = Math.min(source.height, Math.max(...boxes.map(b => b.y + b.h)) + 20) - y;
    if (w < 1 || h < 1) return null;
    try {
      const scale = Math.min(1, 1400 / Math.max(w, h));
      const copy = document.createElement('canvas');
      copy.width = Math.max(1, Math.round(w * scale)); copy.height = Math.max(1, Math.round(h * scale));
      copy.getContext('2d')?.drawImage(source, x, y, w, h, 0, 0, copy.width, copy.height);
      for (const quality of [.75, .5, .3]) {
        const data = copy.toDataURL('image/jpeg', quality).split(',')[1];
        if (data && data.length < 1_300_000) return data;
      }
    } catch { /* The text alone still gives a useful summary. */ }
    return null;
  }
  function undoAction() {
    undo.current?.undo();
  }
  function redoAction() {
    undo.current?.redo();
  }
  function deleteSelected() {
    if (selected) doc.transact(() => elements.delete(selected), LOCAL);
    setSelected(null);
    stopTyping();
    reportActivity(lastPointer.current, null, 'viewing');
  }
  function clearCanvas() {
    if (window.confirm('Clear all current elements for everyone? This can be undone locally.')) {
      undo.current?.stopCapturing();
      doc.transact(() => elements.clear(), LOCAL);
      undo.current?.stopCapturing();
      activityTarget.current = null;
      reportActivity(lastPointer.current, null, 'viewing');
    }
  }
  function exportBackup() {
    const blob = new Blob([new Uint8Array(Y.encodeStateAsUpdate(doc)).buffer], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = 'sheet-backup.yjs'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [contenteditable="true"]'))) return;
      const key = event.key.toLowerCase();
      const modifier = event.ctrlKey || event.metaKey;
      if (modifier) {
        if (proposal && (event.key === 'Enter' || event.key === 'Backspace')) {
          event.preventDefault();
          if (event.key === 'Enter') keepProposal();
          else setProposal(null);
        } else if (key === 'z') {
          event.preventDefault();
          if (event.shiftKey) redoAction();
          else undoAction();
        } else if (key === 'y' && !event.shiftKey) {
          event.preventDefault();
          redoAction();
        }
        return;
      }
      if (event.altKey) return;
      if (event.key === '?') {
        event.preventDefault();
        if (shortcutsHelp.current) shortcutsHelp.current.open = !shortcutsHelp.current.open;
        return;
      }
      if (event.key === 'Escape') {
        setTool('select');
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        deleteSelected();
        return;
      }
      if (event.shiftKey) {
        if (key === 'c') {
          event.preventDefault();
          clearCanvas();
        } else if (key === 'b') {
          event.preventDefault();
          exportBackup();
        } else if (key === 'i') {
          event.preventDefault();
          restoreInput.current?.click();
        }
        return;
      }
      const toolShortcuts: Record<string, Tool> = {
        v: 'select',
        t: 'text',
        p: 'pen',
        e: 'eraser',
        r: 'rect',
        c: 'ellipse',
        l: 'line'
      };
      const nextTool = toolShortcuts[key];
      if (nextTool) setTool(nextTool);
      else if (key === 'i') imageInput.current?.click();
      else if (key === 'k') colorInput.current?.click();
      else if (key === 'a' && ai) { event.preventDefault(); setAssistantOpen(true); }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  function begin(event: React.PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0 || pointer.current !== null) return;
    pointer.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    undo.current?.stopCapturing();
    stopTyping();
    const p = position(event);
    lastPointer.current = p;
    if (tool === 'eraser') { erase(p); return; }
    if (tool === 'select') {
      const current = selected ? elements.get(selected) : undefined;
      if (current instanceof Y.Map) {
        const b = bounds(current);
        if (current.get('kind') === 'image') {
          const angle = rotation(current);
          const local = imageLocalPoint(p, b, angle);
          const handle = imageRotationHandle(b, angle);
          if (Math.hypot(p.x - handle.x, p.y - handle.y) < 14) {
            const center = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
            gesture.current = { id: selected!, mode: 'rotate', start: p, initial: frame(current), box: b, initialRotation: angle, startAngle: Math.atan2(p.y - center.y, p.x - center.x) };
            reportActivity(p, selected, 'moving');
            return;
          }
          if (Math.abs(local.x - b.w / 2) < 20 && Math.abs(local.y - b.h / 2) < 20) {
            gesture.current = { id: selected!, mode: 'resize', start: p, initial: frame(current), box: b, initialRotation: angle };
            reportActivity(p, selected, 'moving');
            return;
          }
        }
        if (Math.hypot(p.x - b.x - b.w, p.y - b.y - b.h) < 20) {
          gesture.current = { id: selected!, mode: 'resize', start: p, initial: frame(current), box: b };
          return;
        }
      }
      const id = hit(p);
      setSelected(id);
      reportActivity(p, id, 'viewing');
      if (id) {
        const element = elements.get(id)!;
        gesture.current = { id, mode: 'move', start: p, initial: frame(element), box: bounds(element) };
      }
      return;
    }
    if (elements.size >= 1000) { window.alert('This MVP is limited to 1,000 elements per sheet.'); return; }
    const id = addElement(doc, elements, tool, p, color);
    setSelected(id);
    lastPointer.current = p;
    if (tool === 'text') reportTyping(id);
    else reportActivity(p, id, 'moving');
    const element = elements.get(id)!;
    if (tool === 'text') { setTool('select'); return; }
    gesture.current = { id, mode: tool === 'pen' ? 'pen' : 'create', start: p, initial: frame(element), box: bounds(element) };
  }
  function move(event: React.PointerEvent<HTMLCanvasElement>) {
    if (pointer.current !== event.pointerId) {
      const p = position(event);
      lastPointer.current = p;
      // Nudging the mouse mid-sentence must not hide the typing label.
      if (!typingTimer.current) reportActivity(p, hit(p), 'viewing');
      return;
    }
    const p = position(event);
    lastPointer.current = p;
    if (tool === 'eraser') { erase(p); return; }
    const g = gesture.current;
    if (!g) return;
    const element = elements.get(g.id);
    if (!(element instanceof Y.Map)) return;
    doc.transact(() => {
      if (g.mode === 'pen') {
        const ps = element.get('points');
        if (!(ps instanceof Y.Array) || ps.length >= 2048) return;
        const point = { x: p.x - g.start.x, y: p.y - g.start.y };
        const previous = ps.get(ps.length - 1) as Point;
        if (Math.hypot(previous.x - point.x, previous.y - point.y) > 2) ps.push([point]);
      } else if (g.mode === 'create') {
        element.set('frame', { x: Math.min(g.start.x, p.x), y: Math.min(g.start.y, p.y), w: Math.max(1, Math.abs(p.x - g.start.x)), h: Math.max(1, Math.abs(p.y - g.start.y)) });
        if (element.get('kind') === 'line') element.set('reverse', (p.x - g.start.x) * (p.y - g.start.y) < 0);
      } else if (g.mode === 'move') {
        element.set('frame', { ...g.initial, x: g.initial.x + p.x - g.start.x, y: g.initial.y + p.y - g.start.y });
      } else if (g.mode === 'rotate') {
        const center = { x: g.initial.x + g.initial.w / 2, y: g.initial.y + g.initial.h / 2 };
        const currentAngle = Math.atan2(p.y - center.y, p.x - center.x);
        element.set('rotation', (g.initialRotation ?? 0) + currentAngle - (g.startAngle ?? currentAngle));
      } else if (element.get('kind') === 'image') {
        const startLocal = imageLocalPoint(g.start, g.box, g.initialRotation ?? 0);
        const currentLocal = imageLocalPoint(p, g.box, g.initialRotation ?? 0);
        const widthScale = (g.box.w + currentLocal.x - startLocal.x) / g.box.w;
        const heightScale = (g.box.h + currentLocal.y - startLocal.y) / g.box.h;
        const scale = Math.max(10 / Math.min(g.initial.w, g.initial.h), Math.abs(widthScale - 1) >= Math.abs(heightScale - 1) ? widthScale : heightScale);
        element.set('frame', { ...g.initial, w: g.initial.w * scale, h: g.initial.h * scale });
      } else {
        const sx = Math.max(10, g.box.w + p.x - g.start.x) / g.box.w;
        const sy = Math.max(10, g.box.h + p.y - g.start.y) / g.box.h;
        element.set('frame', { x: g.box.x + (g.initial.x - g.box.x) * sx, y: g.box.y + (g.initial.y - g.box.y) * sy, w: g.initial.w * sx, h: g.initial.h * sy });
      }
    }, LOCAL);
    reportActivity(p, g.id, 'moving');
  }
  function end(event: React.PointerEvent<HTMLCanvasElement>) {
    if (pointer.current !== event.pointerId) return;
    move(event);
    gesture.current = null;
    pointer.current = null;
    if (!typingTimer.current) reportActivity(lastPointer.current, activityTarget.current, 'viewing');
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    undo.current?.stopCapturing();
  }

  async function addImage(event: React.ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    try {
      if (elements.size >= 1000) throw new Error('This MVP is limited to 1,000 elements per sheet.');
      if (file.size > MAX_IMAGE_SIZE) throw new Error('Images must be 2 MiB or smaller.');
      if (!IMAGE_TYPES.includes(file.type.toLowerCase())) throw new Error('Choose a PNG, JPEG, WebP, GIF, AVIF, or BMP image.');
      const bitmap = await createImageBitmap(file);
      const sourceWidth = bitmap.width;
      const sourceHeight = bitmap.height;
      bitmap.close();
      if (sourceWidth * sourceHeight > MAX_IMAGE_PIXELS) throw new Error('Images must be 40 megapixels or smaller.');
      const imageId = await uploadImageAsset(sheetId, file);
      const scale = Math.min(1, 360 / sourceWidth, 280 / sourceHeight);
      const width = sourceWidth * scale;
      const height = sourceHeight * scale;
      undo.current?.stopCapturing();
      const rect = canvas.current?.getBoundingClientRect();
      const visibleCenter = rect ? (window.innerHeight / 2 - rect.top) * canvasHeight / rect.height : canvasHeight / 2;
      const id = addImageElement(doc, elements, { x: (WIDTH - width) / 2, y: Math.max(0, Math.min(canvasHeight - height, visibleCenter - height / 2)) }, imageId, width, height);
      setSelected(id);
      setTool('select');
      reportActivity({ x: WIDTH / 2, y: HEIGHT / 2 }, id, 'viewing');
    } catch (cause) {
      window.alert(cause instanceof Error ? cause.message : 'Could not add this image.');
    } finally {
      input.value = '';
    }
  }

  const active = selected ? elements.get(selected) : undefined;
  const text = active instanceof Y.Map ? active.get('text') : undefined;
  const textFrame = active instanceof Y.Map && text instanceof Y.Text ? frame(active) : null;
  const suppliedTextColor = active instanceof Y.Map ? active.get('color') : undefined;
  const activeStyle = active instanceof Y.Map ? textStyle(active) : null;
  const textColor = typeof suppliedTextColor === 'string' && /^#[0-9a-f]{6}$/i.test(suppliedTextColor) ? suppliedTextColor : '#18243a';
  function resizeText(value: string, typed: boolean) {
    if (!(active instanceof Y.Map) || !(text instanceof Y.Text) || active.get('text') !== text) return;
    const context = canvas.current?.getContext('2d');
    if (!context) return;
    const current = frame(active);
    const next = textFrameFor(value, current, context, canvasHeight, textStyle(active));
    if (Math.abs(current.w - next.w) > 1 || Math.abs(current.h - next.h) > 1) {
      doc.transact(() => active.set('frame', next), LOCAL);
    }
    // Text arriving from someone else also resizes the box, but is not our typing.
    if (typed) reportTyping(selected);
  }

  return <>
    <div className="sheet-controls">
      {header}
    <div className="toolbar" aria-label="Drawing tools">
      {tools.map(([value, label]) => {
        const shortcut = value === 'select' ? 'V' : value === 'ellipse' ? 'C' : value[0].toUpperCase();
        return <button key={value} title={`${label} (${shortcut})`} aria-keyshortcuts={shortcut} aria-pressed={tool === value} onClick={() => setTool(value)}>{label}</button>;
      })}
      <label className="import-label" title="Add image (I)">Add image<input ref={imageInput} aria-label="Choose image" type="file" accept={IMAGE_TYPES.join(',')} onChange={addImage} /></label>
      <input ref={colorInput} aria-label="Ink color" title="Ink color (K)" type="color" value={color} onChange={e => setColor(e.target.value)} />
      <button title="Undo (Ctrl+Z)" aria-keyshortcuts="Control+Z Meta+Z" onClick={undoAction}>Undo</button>
      <button title="Redo (Ctrl+Y or Ctrl+Shift+Z)" aria-keyshortcuts="Control+Y Control+Shift+Z Meta+Y Meta+Shift+Z" onClick={redoAction}>Redo</button>
      <button title="Delete selected (Delete)" aria-keyshortcuts="Delete Backspace" disabled={!active} onClick={deleteSelected}>Delete</button>
      <button title="Rotate selected image 90 degrees" disabled={active?.get('kind') !== 'image'} onClick={() => {
        if (!(active instanceof Y.Map)) return;
        undo.current?.stopCapturing();
        doc.transact(() => active.set('rotation', rotation(active) + Math.PI / 2), LOCAL);
        undo.current?.stopCapturing();
      }}>Rotate image</button>
      {ai && <button className="ai-button" title="AI assistant (A)" aria-keyshortcuts="A" aria-expanded={assistantOpen} onClick={() => setAssistantOpen(open => !open)}>AI assistant</button>}
      <button title="Clear all (Shift+C)" aria-keyshortcuts="Shift+C" onClick={clearCanvas}>Clear</button>
      <button title="Export backup (Shift+B)" aria-keyshortcuts="Shift+B" onClick={exportBackup}>Export backup</button>
      <label className="import-label" title="Restore backup (Shift+I)">Restore backup<input ref={restoreInput} aria-label="Restore backup file" type="file" accept=".yjs" onChange={async event => {
        const file = event.target.files?.[0];
        if (!file) return;
        try {
          if (file.size > 2 * 1024 * 1024) throw new Error('Backup exceeds 2 MiB');
          if (!window.confirm('Merge this backup into the current sheet for everyone?')) return;
          const data = new Uint8Array(await file.arrayBuffer());
          const test = new Y.Doc();
          try { Y.applyUpdate(test, data); } finally { test.destroy(); }
          Y.applyUpdate(doc, data, LOCAL);
        } catch { window.alert('Invalid or oversized backup'); }
        event.target.value = '';
      }} /></label>
      <details className="keyboard-shortcuts" ref={shortcutsHelp}>
        <summary title="Show keyboard shortcuts (?)">Shortcuts (?)</summary>
        <div className="shortcut-panel" aria-label="Keyboard shortcuts">
          <strong>Tools</strong><span>V Select · T Text · P Pen · E Eraser</span>
          <span>R Rectangle · C Circle · L Line · Esc Select</span>
          <strong>Actions</strong><span>Ctrl/⌘+Z Undo · Ctrl/⌘+Y or Ctrl/⌘+Shift+Z Redo</span>
          <span>Delete / Backspace Delete selected · Shift+C Clear all</span>
          <span>I Add image · K Ink color · Shift+I Restore backup · Shift+B Export backup</span>
          {ai && <span>A AI assistant · Ctrl/⌘+Enter Keep draft · Ctrl/⌘+Backspace Discard draft</span>}
          <span>Press ? to show or hide this guide. Shortcuts pause while typing in text or form fields.</span>
        </div>
      </details>
    </div>
    </div>
    <p className="hint">Select and drag to move. Drag the blue corner to resize; images keep their proportions. Drag the image handle or use Rotate image to turn it. Text boxes grow and shrink with their text. Add images up to 2 MiB in size. Scroll down to extend the sheet.</p>
    {imageError && <p className="error" role="alert">{imageError}</p>}
    <div className="canvas-stage">
      <div className="canvas-shell">
        <canvas aria-label="Shared canvas" ref={canvas} width={WIDTH} height={canvasHeight} onPointerDown={begin} onPointerMove={move} onPointerUp={end} onPointerCancel={end} />
        {text instanceof Y.Text && textFrame && activeStyle && <TextEditor key={selected} text={text} color={textColor} onTextChange={resizeText} style={{
          left: `${(textFrame.x + activeStyle.padding) / WIDTH * 100}%`,
          top: `${(textFrame.y + activeStyle.padding) / canvasHeight * 100}%`,
          width: `${Math.max(1, textFrame.w - activeStyle.padding * 2 - 6) / WIDTH * 100}%`,
          height: `${Math.max(1, textFrame.h - (activeStyle.size === 22 ? activeStyle.padding * 2 + 6 : activeStyle.padding * 2)) / canvasHeight * 100}%`,
          fontSize: `${activeStyle.size / WIDTH * 100}cqw`
        }} />}
        {ai && !proposal && text instanceof Y.Text && textFrame && <TextTools key={`ai-${selected}`} sheetId={sheetId} text={text} beforeChange={() => undo.current?.stopCapturing()} style={{
          left: `${Math.max(0, Math.min(WIDTH * .7, textFrame.x)) / WIDTH * 100}%`,
          top: `calc(${(textFrame.y + textFrame.h) / canvasHeight * 100}% + 12px)`
        }} />}
        {activities.map(activity => {
          const target = activity.action === 'editing' && activity.selected ? elements.get(activity.selected) : undefined;
          const box = target instanceof Y.Map ? bounds(target) : null;
          const action = activity.action === 'editing' ? 'editing' : activity.action === 'moving' ? 'moving' : 'viewing';
          const title = `${activity.name} · ${action} ${activity.label.toLowerCase()}`;
          // While someone types, pin their label to the text box instead of their mouse position.
          if (box) return <div key={activity.id} className="remote-typing" title={title} style={{ borderColor: activity.color, left: `${box.x / WIDTH * 100}%`, top: `${box.y / canvasHeight * 100}%`, width: `${box.w / WIDTH * 100}%`, height: `${box.h / canvasHeight * 100}%` }}>
            <span className={`remote-activity-tag${box.y < 30 ? ' below' : ''}`} style={{ background: activity.color }}>{activity.name} is typing…</span>
          </div>;
          return <div key={activity.id} className="remote-activity" style={{ left: `${activity.x / WIDTH * 100}%`, top: `${activity.y / canvasHeight * 100}%` }} title={title}>
            <span className="remote-cursor" style={{ background: activity.color }} />
            <span className="remote-activity-tag" style={{ background: activity.color }}>{activity.name}</span>
          </div>;
        })}
      </div>
      <div className="canvas-scroll-gutter" role="region" aria-label="Swipe here to scroll the sheet" />
    </div>
    {proposal && <div className="proposal-bar" role="region" aria-label="AI draft">
      <span role="status"><strong>{proposal.title}</strong><small>Draft, only you can see it</small></span>
      <button className="primary" title="Keep (Ctrl+Enter)" onClick={keepProposal}>Keep</button>
      <button title="Discard (Ctrl+Backspace)" onClick={() => setProposal(null)}>Discard</button>
    </div>}
    {ai && <AiPanel open={assistantOpen} onClose={() => setAssistantOpen(false)} sheetId={sheetId} elements={elements} remaining={ai.remaining} pending={proposal !== null} replaceable={replaceable} onPropose={propose} picture={boardPicture} />}
  </>;
}
