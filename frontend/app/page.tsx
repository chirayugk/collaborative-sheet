'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';

export default function Home() {
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const router = useRouter();
  return <main className="card">
    <h1>Collaborative Sheet</h1>
    <p>A shared canvas for text, sketches, and simple shapes. No accounts required.</p>
    <div className="actions"><a className="button primary" href="/create">Create a sheet</a></div>
    <form onSubmit={event => {
      event.preventDefault();
      try {
        const target = new URL(url, window.location.origin);
        const match = target.pathname.match(/^\/sheet\/([a-f0-9]{32})\/?$/);
        if (!match) throw new Error();
        router.push(`/sheet/${match[1]}`);
      } catch { setError('Enter a sheet URL ending in /sheet/ followed by its 32-character ID.'); }
    }}>
      <label>Open a shared link<input aria-label="Sheet URL" value={url} onChange={event => setUrl(event.target.value)} placeholder="http://localhost:3000/sheet/…" required /></label>
      <button>Open sheet</button>
      {error && <p role="alert" className="error">{error}</p>}
    </form>
  </main>;
}
