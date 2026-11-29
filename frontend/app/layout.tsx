import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = { title: 'Collaborative Sheet', description: 'A small collaborative canvas with durable CRDT synchronization.' };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
