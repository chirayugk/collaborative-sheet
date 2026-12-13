import type { Metadata } from 'next';
import { AccountControl, AuthProvider } from '../lib/auth';
import './globals.css';

export const metadata: Metadata = { title: 'Collaborative Sheet', description: 'A small collaborative canvas with durable CRDT synchronization.' };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body><AuthProvider>
    <nav className="topbar"><a className="brand" href="/">Collaborative Sheet</a><AccountControl /></nav>
    {children}
  </AuthProvider></body></html>;
}
