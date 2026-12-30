'use client';
import { useEffect, useState } from 'react';
import { explainChanges, getChanges, type Changes } from '../lib/ai';

const KINDS: Record<string, string> = { text: 'text box', rect: 'rectangle', ellipse: 'circle', line: 'line', pen: 'drawing', image: 'image' };
const VERBS = { added: 'Added', edited: 'Edited', moved: 'Moved', removed: 'Removed' };

export default function AwayRecap({ sheetId, ai }: { sheetId: string; ai: boolean }) {
  const [changes, setChanges] = useState<Changes | null>(null);
  const [recap, setRecap] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    // A recap is a convenience: if it cannot load, the sheet opens as usual.
    void getChanges(sheetId).then(result => { if (active) setChanges(result.changes); }).catch(() => {});
    return () => { active = false; };
  }, [sheetId]);

  if (!changes) return null;
  const totals = (Object.keys(VERBS) as (keyof typeof VERBS)[]).filter(key => changes.counts[key]).map(key => `${changes.counts[key]} ${key}`).join(', ');
  return <section className="away-recap" aria-label="What changed while you were away">
    <div>
      <strong>While you were away</strong> (since {new Date(changes.since).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}): {totals}. Edited by {changes.editors.join(', ')}.
      {recap && <p>{recap}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <details>
        <summary>Show changes</summary>
        <ul>{changes.items.map((item, index) => <li key={index}>{VERBS[item.change]} {KINDS[item.kind] ?? 'item'}{(item.after || item.before) && `: ${(item.after || item.before).replace(/\s+/g, ' ').slice(0, 120)}`}</li>)}</ul>
      </details>
    </div>
    <div className="away-actions">
      {ai && !recap && <button type="button" disabled={busy} title="Sends these changes to OpenAI" onClick={async () => {
        setBusy(true); setError('');
        try { setRecap((await explainChanges(sheetId, changes)).recap); }
        catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not explain the changes.'); }
        finally { setBusy(false); }
      }}>{busy ? 'Explaining…' : 'Explain simply'}</button>}
      <button type="button" onClick={() => setChanges(null)}>Dismiss</button>
    </div>
  </section>;
}
