'use client';
import { useLayoutEffect, useRef } from 'react';
import type { CSSProperties } from 'react';
import * as Y from 'yjs';
import { LOCAL } from '../lib/document';

export default function TextEditor({ text, color, style, onTextChange }: { text: Y.Text; color: string; style: CSSProperties; onTextChange: (value: string, typed: boolean) => void }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const editing = useRef(false);
  const anchors = useRef<[Y.RelativePosition, Y.RelativePosition] | null>(null);
  const onTextChangeRef = useRef(onTextChange);
  onTextChangeRef.current = onTextChange;

  function remember() {
    const el = input.current;
    if (!el) return;
    anchors.current = [Y.createRelativePositionFromTypeIndex(text, el.selectionStart), Y.createRelativePositionFromTypeIndex(text, el.selectionEnd)];
  }

  useLayoutEffect(() => {
    const el = input.current!;
    el.value = text.toString();
    anchors.current = null;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    const observer = () => {
      if (editing.current) return;
      const selection = anchors.current;
      el.value = text.toString();
      onTextChangeRef.current(el.value, false);
      if (document.activeElement === el && selection && text.doc) {
        const start = Y.createAbsolutePositionFromRelativePosition(selection[0], text.doc);
        const end = Y.createAbsolutePositionFromRelativePosition(selection[1], text.doc);
        if (start && end) el.setSelectionRange(start.index, end.index);
      }
    };
    text.observe(observer);
    return () => text.unobserve(observer);
  }, [text]);

  return <textarea className="inline-text-editor" style={{ ...style, color }} id="element-text" aria-label="Element text" placeholder="Select to edit text" ref={input} maxLength={20000} onSelect={remember} onKeyUp={remember} onClick={remember} onChange={event => {
      const oldValue = text.toString(), newValue = event.target.value;
      let start = 0;
      while (start < oldValue.length && start < newValue.length && oldValue[start] === newValue[start]) start++;
      let endOld = oldValue.length, endNew = newValue.length;
      while (endOld > start && endNew > start && oldValue[endOld - 1] === newValue[endNew - 1]) { endOld--; endNew--; }
      editing.current = true;
      text.doc?.transact(() => {
        if (endOld > start) text.delete(start, endOld - start);
        if (endNew > start) text.insert(start, newValue.slice(start, endNew));
      }, LOCAL);
      editing.current = false;
      onTextChangeRef.current(newValue, true);
      remember();
    }} />;
}
