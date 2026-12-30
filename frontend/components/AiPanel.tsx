'use client';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { githubLink, looseNotes, proposeDesign, proposeSummary, proposeTidy, requestDesign, requestSummary, requestTidy, summaryText, type Design, type Proposal, type Summary } from '../lib/ai';
import type { Elements } from '../lib/document';

type Entry = { id: number; role: 'user' | 'assistant'; content: string; summary?: Summary };
const MEMORY_LIMIT = 10;
const PROMPT_LIMIT = 2000;
const EXAMPLES = ['Design a URL shortener for 1 million users', 'Draw the architecture of https://github.com/fastapi/full-stack-fastapi-template', 'SWOT for a coffee shop', 'Plan a product launch'];

export default function AiPanel({ open, onClose, sheetId, elements, remaining, pending, replaceable, onPropose, picture }: {
  open: boolean; onClose: () => void; sheetId: string; elements: Elements; remaining: number; pending: boolean;
  replaceable: (lineage: string) => string[]; onPropose: (proposal: Proposal) => void; picture: () => string | null;
}) {
  const [memory, setMemory] = useState<Entry[]>([]);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [left, setLeft] = useState(remaining);
  const design = useRef<{ value: Design; lineage: string; repository?: string } | null>(null);
  const nextId = useRef(1);
  const run = useRef(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const contextWindow = useRef<HTMLDivElement>(null);

  useEffect(() => { if (open) input.current?.focus(); }, [open]);
  useEffect(() => { contextWindow.current?.scrollTo({ top: contextWindow.current.scrollHeight }); }, [memory, busy, error]);
  useEffect(() => () => { run.current++; }, []);

  function remember(...entries: Omit<Entry, 'id'>[]) {
    // What is visible is exactly what the assistant remembers: old messages leave both together.
    setMemory(current => [...current, ...entries.map(entry => ({ ...entry, id: nextId.current++ }))].slice(-MEMORY_LIMIT));
  }
  function forget() {
    run.current++;
    design.current = null;
    setMemory([]); setBusy(''); setError('');
  }
  async function attempt(label: string, task: (current: () => boolean) => Promise<void>) {
    const ticket = ++run.current;
    const current = () => ticket === run.current;
    setBusy(label); setError(''); setLeft(value => Math.max(0, value - 1));
    try { await task(current); }
    catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : 'Something went wrong. Try again.'); }
    finally { if (current()) setBusy(''); }
  }

  function send(event?: FormEvent) {
    event?.preventDefault();
    const text = prompt.trim();
    if (!text || busy) return;
    const link = githubLink(text);
    void attempt(link ? 'Reading the GitHub repository and drawing it…' : 'Designing your board…', async current => {
      const previous = design.current;
      const result = await requestDesign(sheetId, text, memory.map(({ role, content }) => ({ role, content: content.slice(0, 4000) })), previous?.value ?? null, link ? undefined : previous?.repository);
      if (!current()) return;
      setPrompt('');
      let reply = result.reply;
      if (result.layout !== 'none') {
        const updating = result.updates_previous && previous !== null;
        const lineage = updating ? previous.lineage : crypto.randomUUID();
        design.current = { value: result, lineage, repository: link ?? (updating ? previous.repository : undefined) };
        onPropose(proposeDesign(elements, result, lineage, updating ? replaceable(lineage) : []));
        reply += '\n\nThe draft is on your board. Keep or discard it there.';
      }
      remember({ role: 'user', content: text }, { role: 'assistant', content: reply });
    });
  }
  function summarize() {
    if (!elements.size) { setError('This board is empty. Add something to it first.'); return; }
    void attempt('Reading the board…', async current => {
      const summary = await requestSummary(sheetId, picture());
      if (current()) remember({ role: 'user', content: 'Summarize the board' }, { role: 'assistant', content: summaryText(summary), summary });
    });
  }
  function tidy() {
    const { notes, headings } = looseNotes(elements);
    if (notes.length < 3) { setError('Tidy up needs at least three separate text notes. Diagrams and text inside shapes stay where they are.'); return; }
    if (notes.length > 150) { setError('Tidy up works with up to 150 notes.'); return; }
    void attempt('Grouping your notes…', async current => {
      const { groups } = await requestTidy(sheetId, notes, headings.slice(0, 20).map(heading => heading.text.slice(0, 200)));
      if (!current()) return;
      onPropose(proposeTidy(elements, groups, headings.map(heading => heading.id)));
      remember({ role: 'user', content: 'Tidy up the notes' }, { role: 'assistant', content: `I grouped the notes under: ${groups.map(group => group.heading).join(', ')}.\n\nKeep or discard the new arrangement on your board.` });
    });
  }

  const blocked = !!busy || pending;
  const blockedReason = pending ? 'Keep or discard the draft first' : undefined;
  return <aside className={`ai-panel${open ? ' open' : ''}`} aria-label="AI assistant" inert={!open} onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
    <header>
      <strong>AI assistant</strong>
      <button type="button" aria-label="Close AI assistant" onClick={onClose}>×</button>
    </header>
    <div className="ai-actions">
      <button type="button" disabled={blocked} title={blockedReason ?? 'Explain the whole board in simple terms'} onClick={summarize}>Summarize board</button>
      <button type="button" disabled={blocked} title={blockedReason ?? 'Group related notes under headings'} onClick={tidy}>Tidy up notes</button>
    </div>
    <div className="ai-context" ref={contextWindow} role="log" aria-label="Context the assistant remembers" tabIndex={0}>
      {!memory.length && !busy && <div className="ai-empty">
        <p>Describe a system or a plan, or paste a public GitHub link to see its architecture. You get a draft on the board that only you can see until you keep it.</p>
        {EXAMPLES.map(example => <button type="button" key={example} onClick={() => { setPrompt(example); input.current?.focus(); }}>{example}</button>)}
      </div>}
      {memory.map(entry => <div key={entry.id} className={`ai-message ${entry.role}`}>
        <span className="visually-hidden">{entry.role === 'user' ? 'You: ' : 'Assistant: '}</span>{entry.content}
        {entry.summary && <div className="ai-message-actions">
          <button type="button" onClick={async () => {
            try { await navigator.clipboard.writeText(entry.content); setCopied(true); setTimeout(() => setCopied(false), 1500); }
            catch { setError('Copying is blocked by your browser. Select the text instead.'); }
          }}>{copied ? 'Copied' : 'Copy'}</button>
          <button type="button" disabled={pending} title={blockedReason} onClick={() => onPropose(proposeSummary(elements, entry.summary!))}>Add to sheet</button>
        </div>}
      </div>)}
      {busy && <p className="ai-busy" role="status">{busy}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
    <form onSubmit={send}>
      <div className="ai-memory">
        <span title="The assistant remembers only the messages shown above. They are not stored and disappear when you leave this page.">Remembers {memory.length} of {MEMORY_LIMIT} messages</span>
        <button type="button" disabled={!memory.length && !busy} onClick={forget}>{busy ? 'Stop and forget' : 'Forget'}</button>
      </div>
      <textarea ref={input} rows={3} maxLength={PROMPT_LIMIT} value={prompt} aria-label="Describe what to design" placeholder={memory.length ? 'Ask for a change, e.g. “add a cache”' : 'Design a system for…, or paste a GitHub link'} onChange={event => setPrompt(event.target.value)} onKeyDown={event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
      }} />
      <button className="primary" disabled={!prompt.trim() || !!busy}>Generate</button>
      <small>{left} AI requests left today. Your prompt, files from a linked repository, and the board for summaries and tidying go to the AI provider only when you use these buttons.</small>
    </form>
  </aside>;
}
