import { setupDomEnvironment } from '../test/domSetup';
setupDomEnvironment();

import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AccountSettingsDialog } from '../components/AccountSettingsDialog';
import { AuthView } from '../components/AuthView';
import { DashboardPage } from '../components/DashboardPage';
import { AiAssistantPanel } from '../components/workspace/AiAssistantPanel';
import { getCapabilitiesForRole } from '../hooks/usePermissions';
import { AuthProvider } from '../state/authStore';
import { UiProvider, useUiStore } from '../state/uiStore';

const activeClients: QueryClient[] = [];

function ToastObserver() {
  const { toasts } = useUiStore();
  return (
    <div data-testid="toast-observer">
      {toasts.map((t) => (
        <div key={t.id}>
          <span>{t.title}</span>
          {t.description && <span>{t.description}</span>}
        </div>
      ))}
    </div>
  );
}

test.afterEach(() => {
  cleanup();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
});

test('AccountSettingsDialog & AuthProvider restore persisted preferences after refresh and update profile, preferences, and password', async () => {
  const originalFetch = globalThis.fetch;
  let storedUser = {
    id: 'u-mod2',
    name: 'Om Upadhyay',
    email: 'om@devsync.dev',
    avatarColor: '#6366F1',
    preferences: {
      aiSuggestions: false,
      suggestionDelayMs: 950,
    },
  };

  let lastPasswordBody: Record<string, unknown> | null = null;
  const patchCalls: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';

    if (url.endsWith('/auth/refresh')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            accessToken: 'jwt-refreshed',
            user: storedUser,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/auth/me')) {
      return new Response(
        JSON.stringify({ success: true, data: { user: storedUser } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/projects') && method === 'GET') {
      return new Response(
        JSON.stringify({ success: true, data: { owned: [], shared: [] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/users/me') && method === 'PATCH') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      patchCalls.push(body);
      const nextPrefs = {
        ...storedUser.preferences,
        ...((body.preferences as Record<string, unknown>) || {}),
      };
      storedUser = {
        ...storedUser,
        ...(typeof body.name === 'string' ? { name: body.name } : {}),
        ...(typeof body.avatarColor === 'string' ? { avatarColor: body.avatarColor } : {}),
        preferences: {
          aiSuggestions: Boolean(nextPrefs.aiSuggestions),
          suggestionDelayMs: Number(nextPrefs.suggestionDelayMs),
        },
      };
      return new Response(
        JSON.stringify({ success: true, data: { user: storedUser } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/users/me/password') && method === 'PATCH') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      lastPasswordBody = body;
      if (body.currentPassword === 'WrongPass1') {
        return new Response(
          JSON.stringify({
            success: false,
            error: { code: 'INVALID_CREDENTIALS', message: 'Current password incorrect' },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(null, { status: 204 });
    }

    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    activeClients.push(qc);

    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/dashboard']}>
          <UiProvider>
            <AuthProvider>
              <DashboardPage />
            </AuthProvider>
          </UiProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );

    const accountBtns = await screen.findAllByRole('button', { name: 'Account settings' });
    fireEvent.click(accountBtns[0]);

    assert.ok(await screen.findByText('Account Settings'));

    // 1. Update Profile name + avatar colour swatch
    const nameInput = screen.getByLabelText(/Display Name/i);
    fireEvent.change(nameInput, { target: { value: 'Om Architect' } });
    fireEvent.click(screen.getByRole('button', { name: 'Select colour #EC4899' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Profile' }));

    await waitFor(() => {
      assert.equal(patchCalls.length, 1);
      assert.deepEqual(patchCalls[0], { name: 'Om Architect', avatarColor: '#EC4899' });
      assert.ok(screen.getByText('Profile updated.'));
    });

    // 2. Editor & AI tab: verify restored preferences (false, 950 ms), then update them
    fireEvent.click(screen.getByRole('tab', { name: /Editor & AI/i }));
    const suggestionSwitch = screen.getByRole('switch') as HTMLInputElement;
    assert.equal(suggestionSwitch.checked, false);
    assert.ok(screen.getByText('950 ms'));

    fireEvent.click(suggestionSwitch);
    const delaySlider = screen.getByLabelText(/Suggestion Trigger Delay/i);
    fireEvent.change(delaySlider, { target: { value: '1250' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Preferences' }));

    await waitFor(() => {
      assert.equal(patchCalls.length, 2);
      assert.deepEqual(patchCalls[1], {
        preferences: { aiSuggestions: true, suggestionDelayMs: 1250 },
      });
      assert.ok(screen.getByText('Editor suggestion preferences saved.'));
    });

    // 3. Password tab: validation, 401 wrong current password, and valid update
    fireEvent.click(screen.getByRole('tab', { name: /Password/i }));
    const currentPw = screen.getByLabelText(/^Current Password/i);
    const newPw = screen.getByLabelText(/^New Password/i);

    fireEvent.change(currentPw, { target: { value: 'WrongPass1' } });
    fireEvent.change(newPw, { target: { value: 'weak' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));
    assert.ok(
      await screen.findByText(/8–72 characters and include at least one letter and one number/i)
    );

    fireEvent.change(newPw, { target: { value: 'StrongPass99' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));
    assert.ok(await screen.findByText(/Current password/i));

    fireEvent.change(currentPw, { target: { value: 'CorrectPass1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));
    await waitFor(() => {
      assert.deepEqual(lastPasswordBody, {
        currentPassword: 'CorrectPass1',
        newPassword: 'StrongPass99',
      });
      assert.ok(
        screen.getByText(/Password updated\. All other active sessions have been signed out\./i)
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('AuthProvider loads preferences immediately on login without /auth/me and surfaces failed logout explicitly', async () => {
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || 'GET';

    if (url.endsWith('/auth/refresh')) {
      return new Response(
        JSON.stringify({ success: false, error: { code: 'AUTH_REQUIRED', message: 'No session' } }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/auth/login') && method === 'POST') {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            accessToken: 'jwt-login',
            user: {
              id: 'u-pref',
              name: 'Pref User',
              email: 'pref@devsync.dev',
              avatarColor: '#10B981',
              preferences: { aiSuggestions: false, suggestionDelayMs: 1400 },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('/projects') && method === 'GET') {
      return new Response(
        JSON.stringify({ success: true, data: { owned: [], shared: [] } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.endsWith('/auth/logout') && method === 'POST') {
      return new Response(
        JSON.stringify({ success: false, error: { code: 'SERVER_ERROR', message: 'DB unreachable' } }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  try {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    activeClients.push(qc);

    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/login']}>
          <UiProvider>
            <AuthProvider>
              <ToastObserver />
              <Routes>
                <Route path="/" element={<div>Landing Home</div>} />
                <Route path="/login" element={<AuthView initialMode="login" />} />
                <Route path="/dashboard" element={<DashboardPage />} />
              </Routes>
            </AuthProvider>
          </UiProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );

    const emailInput = await screen.findByLabelText(/Email Address/);
    const passwordInput = screen.getByLabelText(/^Password/);
    fireEvent.change(emailInput, { target: { value: 'pref@devsync.dev' } });
    fireEvent.change(passwordInput, { target: { value: 'Password123' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign In/i }));

    // Open Account Settings on Dashboard directly after login (no /auth/me call occurred)
    const accountBtns = await screen.findAllByRole('button', { name: 'Account settings' });
    fireEvent.click(accountBtns[0]);
    fireEvent.click(screen.getByRole('tab', { name: /Editor & AI/i }));
    const suggestionSwitch = screen.getByRole('switch') as HTMLInputElement;
    assert.equal(suggestionSwitch.checked, false);
    assert.ok(screen.getByText('1400 ms'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    // Trigger Sign out while server /auth/logout returns 500 -> explicit warning surfaced
    fireEvent.click(screen.getAllByRole('button', { name: 'Sign out' })[0]);

    await waitFor(() => {
      assert.ok(screen.getByText('Landing Home'));
      assert.ok(screen.getByText('Signed out locally'));
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Owner, Editor, and Viewer roles can all update AccountSettingsDialog while keeping project permission bounds intact', async () => {
  const originalFetch = globalThis.fetch;

  for (const role of ['owner', 'editor', 'viewer'] as const) {
    cleanup();
    let updatedName = `${role} User`;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';

      if (url.endsWith('/auth/refresh')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              accessToken: `jwt-${role}`,
              user: {
                id: `u-${role}`,
                name: updatedName,
                email: `${role}@devsync.dev`,
                avatarColor: '#3B82F6',
                preferences: { aiSuggestions: true, suggestionDelayMs: 600 },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/auth/me')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              user: {
                id: `u-${role}`,
                name: updatedName,
                email: `${role}@devsync.dev`,
                avatarColor: '#3B82F6',
                preferences: { aiSuggestions: true, suggestionDelayMs: 600 },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/users/me') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { name?: string };
        if (body.name) updatedName = body.name;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              user: {
                id: `u-${role}`,
                name: updatedName,
                email: `${role}@devsync.dev`,
                avatarColor: '#3B82F6',
                preferences: { aiSuggestions: true, suggestionDelayMs: 600 },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/ai/conversations')) {
        return new Response(
          JSON.stringify({ success: true, data: { items: [], page: 1, limit: 20, total: 0 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    try {
      const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      activeClients.push(qc);
      const perms = getCapabilitiesForRole(role);

      render(
        <QueryClientProvider client={qc}>
          <MemoryRouter>
            <UiProvider>
              <AuthProvider>
                <AccountSettingsDialog open={true} onClose={() => {}} />
                <AiAssistantPanel
                  projectId="proj-1"
                  aiEnabled={true}
                  activeFile={null}
                  latestExecution={null}
                  permissions={perms}
                  inlineSuggestionsEnabled={true}
                  onToggleInlineSuggestions={() => {}}
                  onApplyCodeToActiveFile={() => {}}
                />
              </AuthProvider>
            </UiProvider>
          </MemoryRouter>
        </QueryClientProvider>
      );

      // Every role can update their personal profile name via AccountSettingsDialog
      const nameInput = await screen.findByLabelText(/Display Name/i);
      await waitFor(() => {
        assert.equal((nameInput as HTMLInputElement).value, `${role} User`);
      });
      fireEvent.change(nameInput, { target: { value: `${role} Edited` } });
      fireEvent.click(screen.getByRole('button', { name: 'Save Profile' }));
      assert.ok(await screen.findByText('Profile updated.'));

      // Workspace capabilities stay strictly scoped to Owner / Editor / Viewer
      assert.equal(perms.canShareProject, role === 'owner');
      assert.equal(perms.canEditCode, role === 'owner' || role === 'editor');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});
