'use client';
import { useState } from 'react';

// Stable per account, so an avatar and that person's cursor always share a colour.
export function peerColor(key: string): string {
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) % 360;
  return `hsl(${hash} 65% 38%)`;
}

export default function PeerAvatar({ name, picture, color, title }: { name: string; picture: string | null; color: string; title: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  return <span className="peer-avatar" title={title} aria-label={title} role="img" style={{ background: color, borderColor: color }}>
    {picture && failed !== picture
      ? <img src={picture} alt="" referrerPolicy="no-referrer" onError={() => setFailed(picture)} />
      : (Array.from(name.trim())[0] ?? '?').toUpperCase()}
  </span>;
}
