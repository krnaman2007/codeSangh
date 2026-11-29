import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import { authApi, type LoginInput, type RegisterInput } from '../api/auth.api';
import {
  refreshSessionToken,
  setAccessToken,
  setUnauthorizedHandler,
} from '../api/client';
import { ApiClientError } from '../api/errors';
import type { ApiUser, UserPreferences } from '../api/types';
import { queryClient } from '../lib/queryClient';

export type AuthStatus = 'bootstrapping' | 'authenticated' | 'unauthenticated';

export interface LogoutResult {
  serverRevoked: boolean;
  error?: string;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  aiSuggestions: true,
  suggestionDelayMs: 400,
};

export function normalizeUserPreferences(
  raw: ApiUser['preferences'] | undefined
): UserPreferences {
  const prefs = typeof raw === 'object' && raw !== null ? raw : {};
  const delayNum = Number((prefs as Record<string, unknown>).suggestionDelayMs);
  return {
    aiSuggestions:
      typeof (prefs as Record<string, unknown>).aiSuggestions === 'boolean'
        ? Boolean((prefs as Record<string, unknown>).aiSuggestions)
        : DEFAULT_USER_PREFERENCES.aiSuggestions,
    suggestionDelayMs: Number.isFinite(delayNum)
      ? Math.min(2000, Math.max(200, Math.round(delayNum)))
      : DEFAULT_USER_PREFERENCES.suggestionDelayMs,
  };
}

export function normalizeAuthUser(user: ApiUser): ApiUser {
  return {
    ...user,
    preferences: normalizeUserPreferences(user.preferences),
  };
}

interface AuthContextValue {
  status: AuthStatus;
  user: ApiUser | null;
  sessionExpired: boolean;
  login: (input: LoginInput) => Promise<ApiUser>;
  register: (input: RegisterInput) => Promise<ApiUser>;
  logout: () => Promise<LogoutResult>;
  refreshUser: () => Promise<ApiUser | null>;
  updateCurrentUser: (nextUser: ApiUser) => void;
  clearSessionExpired: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return name.trim().slice(0, 2).toUpperCase() || 'DS';
}

export function sanitizeReturnUrl(raw: string | null | undefined): string {
  if (!raw) return '/dashboard';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return '/dashboard';
  }
  if (trimmed === '/login' || trimmed === '/register') {
    return '/dashboard';
  }
  return trimmed;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('bootstrapping');
  const [user, setUser] = useState<ApiUser | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);

  const handleSessionExpiry = useCallback(() => {
    setAccessToken(null);
    setUser(null);
    setStatus('unauthenticated');
    setSessionExpired(true);
    queryClient.clear();
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(handleSessionExpiry);
    return () => setUnauthorizedHandler(null);
  }, [handleSessionExpiry]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    async function bootstrap() {
      const refreshed = await refreshSessionToken();
      if (cancelled) return;

      if (!refreshed?.accessToken) {
        setUser(null);
        setStatus('unauthenticated');
        return;
      }

      if (refreshed.user) {
        setUser(normalizeAuthUser(refreshed.user));
        setStatus('authenticated');
      }

      try {
        const meRes = await authApi.me(controller.signal);
        if (cancelled) return;
        setUser(normalizeAuthUser(meRes.user));
        setStatus('authenticated');
      } catch {
        if (cancelled) return;
        const fallbackUser = refreshed.user ? normalizeAuthUser(refreshed.user) : null;
        setUser(fallbackUser);
        setStatus(fallbackUser ? 'authenticated' : 'unauthenticated');
      }
    }

    bootstrap();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  const login = useCallback(async (input: LoginInput) => {
    const res = await authApi.login(input);
    const normalized = normalizeAuthUser(res.user);
    setAccessToken(res.accessToken);
    setUser(normalized);
    setSessionExpired(false);
    setStatus('authenticated');
    return normalized;
  }, []);

  const register = useCallback(async (input: RegisterInput) => {
    const res = await authApi.register(input);
    const normalized = normalizeAuthUser(res.user);
    setAccessToken(res.accessToken);
    setUser(normalized);
    setSessionExpired(false);
    setStatus('authenticated');
    return normalized;
  }, []);

  const logout = useCallback(async (): Promise<LogoutResult> => {
    let result: LogoutResult = { serverRevoked: true };
    try {
      await authApi.logout();
    } catch (err) {
      result = {
        serverRevoked: false,
        error:
          err instanceof ApiClientError
            ? err.userMessage
            : 'Unable to revoke server session cleanly.',
      };
    } finally {
      setAccessToken(null);
      setUser(null);
      setSessionExpired(false);
      setStatus('unauthenticated');
      queryClient.clear();
    }
    return result;
  }, []);

  const refreshUser = useCallback(async () => {
    try {
      const res = await authApi.me();
      const normalized = normalizeAuthUser(res.user);
      setUser(normalized);
      setStatus('authenticated');
      return normalized;
    } catch {
      return null;
    }
  }, []);

  const updateCurrentUser = useCallback((nextUser: ApiUser) => {
    setUser(normalizeAuthUser(nextUser));
  }, []);

  const clearSessionExpired = useCallback(() => {
    setSessionExpired(false);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        status,
        user,
        sessionExpired,
        login,
        register,
        logout,
        refreshUser,
        updateCurrentUser,
        clearSessionExpired,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside an AuthProvider');
  }
  return ctx;
}
