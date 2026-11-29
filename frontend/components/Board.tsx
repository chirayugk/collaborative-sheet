'use client';
import { useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import TextEditor from './TextEditor';
import { API, uploadImageAsset } from '../lib/api';
import { addElement, addImageElement, bounds, entries, frame, points, LOCAL, type Elements, type ElementMap, type Frame, type Kind, type Point } from '../lib/document';

type Tool = 'select' | 'eraser' | Exclude<Kind, 'image'>;
type Gesture = { id: string; mode: 'move' | 'resize' | 'create' | 'pen'; start: Point; initial: Frame; box: Frame };
const tools: [Tool, string][] = [['select', 'Select'], ['text', 'Text'], ['pen', 'Pen'], ['eraser', 'Eraser'], ['rect', 'Rectangle'], ['ellipse', 'Circle'], ['line', 'Line']];
const WIDTH = 1600, HEIGHT = 1000;
const MAX_IMAGE_SIZE = 2 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 40_000_000;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'image/bmp'];

export default function Board({ doc, sheetId }: { doc: Y.Doc; sheetId: string }) {
  const elements = doc.getMap<ElementMap>('elements') as Elements;
  const canvas = useRef<HTMLCanvasElement>(null);
  const imageCache = useRef(new Map<string, HTMLImageElement>());
  const imageInput = useRef<HTMLInputElement>(null);
  const restoreInput = useRef<HTMLInputElement>(null);
  const colorInput = useRef<HTMLInputElement>(null);
  const shortcutsHelp = useRef<HTMLDetailsElement>(null);
  const [tool, setTool] = useState<Tool>('select');
  const [color, setColor] = useState('#18243a');
  const [selected, setSelected] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [imageError, setImageError] = useState('');
  const gesture = useRef<Gesture | null>(null);
  const undo = useRef<Y.UndoManager | null>(null);
  const pointer = useRef<number | null>(null);

  useEffect(() => {
    const manager = new Y.UndoManager(elements, { trackedOrigins: new Set([LOCAL]), captureTimeout: 300 });
    undo.current = manager;
    return () => { manager.destroy(); undo.current = null; };
  }, [elements]);

  useEffect(() => {
    let scheduled = 0;
    const repaint = () => {
      if (!scheduled) scheduled = requestAnimationFrame(() => { scheduled = 0; setVersion(v => v + 1); });
    };
    elements.observeDeep(repaint);
    return () => { elements.unobserveDeep(repaint); cancelAnimationFrame(scheduled); };
  }, [elements]);

  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    for (const [id, element] of entries(elements)) {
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
          if (image.complete && image.naturalWidth > 0) ctx.drawImage(image, f.x, f.y, f.w, f.h);
        }
      } else if (kind === 'text') {
        if (id !== selected) {
          ctx.beginPath(); ctx.rect(f.x, f.y, f.w, f.h); ctx.clip();
          ctx.font = '22px system-ui';
          ctx.textBaseline = 'top';
          const text = element.get('text');
          const value = text instanceof Y.Text ? text.toString().slice(0, 20000) : '';
          let y = f.y + 5;
          for (const line of (value || 'Select to edit text').split('\n')) {
            let buffer = '';
            for (const char of line) {
              if (buffer && ctx.measureText(buffer + char).width > f.w - 10) { ctx.fillText(buffer, f.x + 5, y); y += 28; buffer = ''; }
              buffer += char;
              if (y > f.y + f.h) break;
            }
            ctx.fillText(buffer, f.x + 5, y); y += 28;
            if (y > f.y + f.h) break;
          }
        }
      }
      ctx.restore();
      if (id === selected) {
        const b = bounds(element);
        ctx.save(); ctx.strokeStyle = '#2563eb'; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
        ctx.strokeRect(b.x - 4, b.y - 4, b.w + 8, b.h + 8);
        ctx.setLineDash([]); ctx.fillStyle = '#2563eb'; ctx.fillRect(b.x + b.w - 6, b.y + b.h - 6, 12, 12); ctx.restore();
      }
    }
  }, [elements, selected, version, sheetId]);

  function position(event: React.PointerEvent<HTMLCanvasElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: Math.max(0, Math.min(WIDTH, (event.clientX - rect.left) * WIDTH / rect.width)), y: Math.max(0, Math.min(HEIGHT, (event.clientY - rect.top) * HEIGHT / rect.height)) };
  }
  function hit(p: Point): string | null {
    for (const [id, element] of entries(elements).reverse()) {
      const b = bounds(element);
      if (p.x >= b.x - 8 && p.x <= b.x + b.w + 8 && p.y >= b.y - 8 && p.y <= b.y + b.h + 8) return id;
    }
    return null;
  }
  function erase(p: Point) {
    const id = hit(p);
    if (id) doc.transact(() => elements.delete(id), LOCAL);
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
  }
  function clearCanvas() {
    if (window.confirm('Clear all current elements for everyone? This can be undone locally.')) {
      undo.current?.stopCapturing();
      doc.transact(() => elements.clear(), LOCAL);
      undo.current?.stopCapturing();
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
        if (key === 'z') {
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
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  function begin(event: React.PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0 || pointer.current !== null) return;
    pointer.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    undo.current?.stopCapturing();
    const p = position(event);
    if (tool === 'eraser') { erase(p); return; }
    if (tool === 'select') {
      const current = selected ? elements.get(selected) : undefined;
      if (current instanceof Y.Map) {
        const b = bounds(current);
        if (Math.hypot(p.x - b.x - b.w, p.y - b.y - b.h) < 20) {
          gesture.current = { id: selected!, mode: 'resize', start: p, initial: frame(current), box: b };
          return;
        }
      }
      const id = hit(p);
      setSelected(id);
      if (id) {
        const element = elements.get(id)!;
        gesture.current = { id, mode: 'move', start: p, initial: frame(element), box: bounds(element) };
      }
      return;
    }
    if (elements.size >= 1000) { window.alert('This MVP is limited to 1,000 elements per sheet.'); return; }
    const id = addElement(doc, elements, tool, p, color);
    setSelected(id);
    const element = elements.get(id)!;
    if (tool === 'text') { setTool('select'); return; }
    gesture.current = { id, mode: tool === 'pen' ? 'pen' : 'create', start: p, initial: frame(element), box: bounds(element) };
  }
  function move(event: React.PointerEvent<HTMLCanvasElement>) {
    if (pointer.current !== event.pointerId) return;
    const p = position(event);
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
      } else if (element.get('kind') === 'image') {
        const widthScale = (g.box.w + p.x - g.start.x) / g.box.w;
        const heightScale = (g.box.h + p.y - g.start.y) / g.box.h;
        const scale = Math.max(10 / Math.min(g.initial.w, g.initial.h), Math.abs(widthScale - 1) >= Math.abs(heightScale - 1) ? widthScale : heightScale);
        element.set('frame', { ...g.initial, w: g.initial.w * scale, h: g.initial.h * scale });
      } else {
        const sx = Math.max(10, g.box.w + p.x - g.start.x) / g.box.w;
        const sy = Math.max(10, g.box.h + p.y - g.start.y) / g.box.h;
        element.set('frame', { x: g.box.x + (g.initial.x - g.box.x) * sx, y: g.box.y + (g.initial.y - g.box.y) * sy, w: g.initial.w * sx, h: g.initial.h * sy });
      }
    }, LOCAL);
  }
  function end(event: React.PointerEvent<HTMLCanvasElement>) {
    if (pointer.current !== event.pointerId) return;
    move(event);
    gesture.current = null;
    pointer.current = null;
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
      const id = addImageElement(doc, elements, { x: (WIDTH - width) / 2, y: (HEIGHT - height) / 2 }, imageId, width, height);
      setSelected(id);
      setTool('select');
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
  const textColor = typeof suppliedTextColor === 'string' && /^#[0-9a-f]{6}$/i.test(suppliedTextColor) ? suppliedTextColor : '#18243a';

  return <>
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
          <span>Press ? to show or hide this guide. Shortcuts pause while typing in text or form fields.</span>
        </div>
      </details>
    </div>
    <p className="hint">Select and drag to move. Drag the blue corner to resize; photos keep their proportions. Select a text box to edit it in place. Add images up to 2 MiB in size.</p>
    {imageError && <p className="error" role="alert">{imageError}</p>}
    <div className="canvas-shell">
      <canvas aria-label="Shared canvas" ref={canvas} width={WIDTH} height={HEIGHT} onPointerDown={begin} onPointerMove={move} onPointerUp={end} onPointerCancel={end} />
      {text instanceof Y.Text && textFrame && <TextEditor key={selected} text={text} color={textColor} style={{
        left: `${(textFrame.x + 5) / WIDTH * 100}%`,
        top: `${(textFrame.y + 5) / HEIGHT * 100}%`,
        width: `${Math.max(1, textFrame.w - 16) / WIDTH * 100}%`,
        height: `${Math.max(1, textFrame.h - 16) / HEIGHT * 100}%`
      }} />}
    </div>
  </>;
}
