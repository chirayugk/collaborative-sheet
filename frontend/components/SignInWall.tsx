'use client';
import { GoogleSignInButton } from '../lib/auth';

export default function SignInWall({ message }: { message: string }) {
  return (
    <main className="card">
      <h1>Sign in required</h1>
      <p>{message}</p>
      <GoogleSignInButton />
    </main>
  );
}
