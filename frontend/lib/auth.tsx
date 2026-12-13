'use client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { requestJson } from './api';

export type Account = { id: string; email: string; name: string; picture: string | null };
type AuthContextValue = {
  user: Account | null;
  loading: boolean;
  error: string;
  signIn: (credential: string) => Promise<void>;
  signOut: () => Promise<void>;
};

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (options: { client_id: string; callback: (response: { credential: string }) => void }) => void;
          renderButton: (element: HTMLElement, options: { theme: string; size: string; text: string; shape: string }) => void;
        };
      };
    };
  }
}

const AuthContext = createContext<AuthContextValue | null>(null);
const buildTimeGoogleClientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID?.trim() ?? '';
let googleScript: Promise<void> | null = null;
let clientIdRequest: Promise<string> | null = null;

// Prefer the build-time value; otherwise ask the backend, which already knows GOOGLE_CLIENT_ID.
function loadGoogleClientId(): Promise<string> {
  if (buildTimeGoogleClientId) return Promise.resolve(buildTimeGoogleClientId);
  if (!clientIdRequest) {
    clientIdRequest = requestJson<{ google_client_id: string | null }>('/api/auth/config')
      .then(result => result.google_client_id?.trim() ?? '')
      .catch(() => { clientIdRequest = null; return ''; });
  }
  return clientIdRequest;
}

function loadGoogleIdentity(): Promise<void> {
  if (window.google) return Promise.resolve();
  if (!googleScript) {
    googleScript = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Google sign-in could not be loaded'));
      document.head.appendChild(script);
    });
  }
  return googleScript;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<Account | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const signIn = useCallback(async (credential: string) => {
    setError('');
    try {
      const account = await requestJson<Account>('/api/auth/google', 'POST', { credential });
      setUser(account);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Google sign-in failed';
      setError(message);
      throw cause;
    }
  }, []);

  const signOut = useCallback(async () => {
    setError('');
    try {
      await requestJson('/api/auth/logout', 'POST');
      setUser(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : 'Sign out failed';
      setError(message);
      throw cause;
    }
  }, []);

  useEffect(() => {
    let active = true;
    void requestJson<{ user: Account | null }>('/api/auth/me').then(result => {
      if (active) setUser(result.user ?? null);
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : 'Could not load your account');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  const value = useMemo(() => ({ user, loading, error, signIn, signOut }), [user, loading, error, signIn, signOut]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside AuthProvider');
  return context;
}

export function GoogleSignInButton() {
  const { signIn, error: authError } = useAuth();
  const [error, setError] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);
  const [googleClientId, setGoogleClientId] = useState(buildTimeGoogleClientId);
  const [clientIdLoaded, setClientIdLoaded] = useState(Boolean(buildTimeGoogleClientId));

  useEffect(() => {
    if (clientIdLoaded) return;
    let active = true;
    void loadGoogleClientId().then(id => {
      if (!active) return;
      setGoogleClientId(id);
      setClientIdLoaded(true);
    });
    return () => { active = false; };
  }, [clientIdLoaded]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element || !googleClientId) return;
    let active = true;
    void loadGoogleIdentity().then(() => {
      if (!active || !window.google) return;
      element.replaceChildren();
      window.google.accounts.id.initialize({
        client_id: googleClientId,
        callback: response => { void signIn(response.credential).catch(() => undefined); }
      });
      window.google.accounts.id.renderButton(element, { theme: 'outline', size: 'large', text: 'signin_with', shape: 'rectangular' });
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : 'Google sign-in could not be loaded');
    });
    return () => { active = false; };
  }, [signIn, googleClientId]);

  if (!clientIdLoaded) return <span className="hint">Loading sign-in…</span>;
  if (!googleClientId) return <span className="hint">Google sign-in is unavailable: set GOOGLE_CLIENT_ID on the backend (or NEXT_PUBLIC_GOOGLE_CLIENT_ID on the frontend).</span>;
  return <div>
    <div ref={containerRef} />
    {(error || authError) && <p className="error" role="alert">{error || authError}</p>}
  </div>;
}

export function AccountControl() {
  const { user, loading, error, signOut } = useAuth();
  const [signOutError, setSignOutError] = useState('');
  if (loading) return <span className="hint">Loading accountâ€¦</span>;
  if (!user) return <GoogleSignInButton />;
  return <div className="account-control">
    {user.picture && <img className="account-avatar" src={user.picture} alt="" referrerPolicy="no-referrer" />}
    <span>{user.name}</span>
    <button onClick={() => { void signOut().catch(cause => setSignOutError(cause instanceof Error ? cause.message : 'Sign out failed')); }}>Sign out</button>
    {(error || signOutError) && <span className="error" role="alert">{signOutError || error}</span>}
  </div>;
}
