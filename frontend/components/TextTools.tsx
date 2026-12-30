'use client';
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import * as Y from 'yjs';
import { streamText, type TextAction } from '../lib/ai';
import { LOCAL } from '../lib/document';

const ACTIONS: [TextAction, string][] = [['rewrite', 'Rewrite'], ['shorten', 'Shorten'], ['grammar', 'Fix grammar'], ['expand', 'Expand'], ['translate', 'Translate']];
const LANGUAGES = ['English', 'Hindi', 'Spanish', 'French', 'German', 'Portuguese', 'Arabic', 'Chinese', 'Japanese'];

export default function TextTools({ sheetId, text, style, beforeChange }: { sheetId: string; text: Y.Text; style: CSSProperties; beforeChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [language, setLanguage] = useState('English');
  const [state, setState] = useState<'idle' | 'working' | 'ready'>('idle');
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const source = useRef('');
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  function discard() {
    request.current?.abort();
    setState('idle'); setResult(''); setError('');
  }
  async function start(action: TextAction) {
    const value = text.toString();
    if (!value.trim()) { setError('Type some text first.'); return; }
    if (value.length > 8000) { setError('The text helper works with up to 8,000 characters.'); return; }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    source.current = value;
    setState('working'); setResult(''); setError('');
    try {
      const finished = await streamText(sheetId, action, value, language, setResult, controller.signal);
      if (controller.signal.aborted) return;
      if (!finished) throw new Error('The AI returned no text. Try again.');
      setResult(finished.slice(0, 20000)); setState('ready');
    } catch (cause) {
      if (controller.signal.aborted) return;
      setState('idle'); setResult('');
      setError(cause instanceof Error ? cause.message : 'The text helper failed. Try again.');
    }
  }
  function keep() {
    if (text.toString() !== source.current) {
      discard();
      setError('This text changed in the meantime, so nothing was replaced. Run it again.');
      return;
    }
    beforeChange();
    text.doc?.transact(() => { text.delete(0, text.length); text.insert(0, result); }, LOCAL);
    beforeChange();
    discard();
    setOpen(false);
  }

  return <div className="text-tools" style={style}>
    {!open ? <button type="button" title="AI text helper" onClick={() => setOpen(true)}>AI text</button> : <div className="text-tools-panel" role="group" aria-label="AI text helper">
      {state === 'idle' && <div className="text-tools-actions">
        {ACTIONS.map(([action, label]) => <button type="button" key={action} onClick={() => void start(action)}>{label}</button>)}
        <select aria-label="Translate into" value={language} onChange={event => setLanguage(event.target.value)}>{LANGUAGES.map(item => <option key={item}>{item}</option>)}</select>
        <button type="button" aria-label="Close AI text helper" onClick={() => { discard(); setOpen(false); }}>×</button>
      </div>}
      {state !== 'idle' && <>
        <div className="text-tools-result" aria-live="polite" aria-busy={state === 'working'}>{result || 'Writing…'}</div>
        <div className="text-tools-actions">
          <button type="button" className="primary" disabled={state !== 'ready'} onClick={keep}>Keep</button>
          <button type="button" onClick={discard}>{state === 'working' ? 'Stop' : 'Discard'}</button>
        </div>
      </>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>}
  </div>;
}
