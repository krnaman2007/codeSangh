import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Check, Eye, EyeOff, KeyRound, LogOut, Sliders, User } from 'lucide-react';
import { ApiClientError } from '../api/errors';
import { usersApi } from '../api/users.api';
import { getInitials, normalizeUserPreferences, useAuth } from '../state/authStore';
import { useUiStore } from '../state/uiStore';
import { Dialog, FormField, GlassButton, GlassPanel, TextInput } from './ui';

export const ACCOUNT_AVATAR_PALETTE = [
  '#6366F1',
  '#EC4899',
  '#10B981',
  '#F59E0B',
  '#8B5CF6',
  '#3B82F6',
  '#EF4444',
  '#14B8A6',
  '#06B6D4',
  '#84CC16',
];

type SettingsTab = 'profile' | 'preferences' | 'password';

export interface AccountSettingsDialogProps {
  open: boolean;
  onClose: () => void;
  initialTab?: SettingsTab;
  onSignOut?: () => void;
}

export function AccountSettingsDialog({
  open,
  onClose,
  initialTab = 'profile',
  onSignOut,
}: AccountSettingsDialogProps) {
  const { user, updateCurrentUser } = useAuth();
  const { pushToast } = useUiStore();

  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);

  // Profile form state
  const [name, setName] = useState('');
  const [avatarColor, setAvatarColor] = useState('#6366F1');
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileStatus, setProfileStatus] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);

  // Preferences form state
  const [aiSuggestions, setAiSuggestions] = useState(true);
  const [suggestionDelayMs, setSuggestionDelayMs] = useState(400);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const [prefsStatus, setPrefsStatus] = useState<string | null>(null);
  const [savingPrefs, setSavingPrefs] = useState(false);

  // Password form state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [showCurrentPw, setShowCurrentPw] = useState(false);
  const [showNewPw, setShowNewPw] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordStatus, setPasswordStatus] = useState<string | null>(null);
  const [savingPassword, setSavingPassword] = useState(false);

  const nameInputId = useId();
  const colorInputId = useId();
  const switchId = useId();
  const delayId = useId();
  const currentPwId = useId();
  const newPwId = useId();
  const profileHeadingId = useId();
  const prefsHeadingId = useId();
  const passwordHeadingId = useId();

  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (!user) return;
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;

    if (justOpened) {
      setActiveTab(initialTab);
      setProfileError(null);
      setProfileStatus(null);
      setPrefsError(null);
      setPrefsStatus(null);
      setCurrentPassword('');
      setNewPassword('');
      setPasswordError(null);
      setPasswordStatus(null);
      setShowCurrentPw(false);
      setShowNewPw(false);
    }

    setName(user.name || '');
    setAvatarColor(user.avatarColor || '#6366F1');
    const prefs = normalizeUserPreferences(user.preferences);
    setAiSuggestions(prefs.aiSuggestions);
    setSuggestionDelayMs(prefs.suggestionDelayMs);
  }, [open, user, initialTab]);

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (trimmed.length < 2 || trimmed.length > 50) {
      setProfileError('Display name must be between 2 and 50 characters.');
      return;
    }
    if (!/^#[0-9A-Fa-f]{6}$/.test(avatarColor.trim())) {
      setProfileError('Avatar colour must be a valid 6-character hex code (e.g. #6366F1).');
      return;
    }

    setSavingProfile(true);
    setProfileError(null);
    setProfileStatus(null);
    try {
      const res = await usersApi.updateMe({
        name: trimmed,
        avatarColor: avatarColor.trim().toUpperCase(),
      });
      updateCurrentUser(res.user);
      setProfileStatus('Profile updated.');
      pushToast('Profile saved', 'success');
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.userMessage : 'Could not update profile details.';
      setProfileError(msg);
    } finally {
      setSavingProfile(false);
    }
  };

  const handleSavePreferences = async (e: FormEvent) => {
    e.preventDefault();
    const clampedDelay = Math.min(2000, Math.max(200, Math.round(Number(suggestionDelayMs) || 400)));
    setSuggestionDelayMs(clampedDelay);

    setSavingPrefs(true);
    setPrefsError(null);
    setPrefsStatus(null);
    try {
      const res = await usersApi.updateMe({
        preferences: {
          aiSuggestions,
          suggestionDelayMs: clampedDelay,
        },
      });
      updateCurrentUser(res.user);
      setPrefsStatus('Editor suggestion preferences saved.');
      pushToast('Preferences saved', 'success');
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.userMessage : 'Could not save editor preferences.';
      setPrefsError(msg);
    } finally {
      setSavingPrefs(false);
    }
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!currentPassword) {
      setPasswordError('Current password is required.');
      return;
    }
    if (
      newPassword.length < 8 ||
      newPassword.length > 72 ||
      !/^(?=.*[A-Za-z])(?=.*\d)/.test(newPassword)
    ) {
      setPasswordError(
        'New password must be 8–72 characters and include at least one letter and one number.'
      );
      return;
    }

    setSavingPassword(true);
    setPasswordError(null);
    setPasswordStatus(null);
    try {
      await usersApi.changePassword({
        currentPassword,
        newPassword,
      });
      setCurrentPassword('');
      setNewPassword('');
      setPasswordStatus('Password updated. All other active sessions have been signed out.');
      pushToast('Password changed', 'success');
    } catch (err) {
      const msg =
        err instanceof ApiClientError ? err.userMessage : 'Could not change password.';
      setPasswordError(msg);
    } finally {
      setSavingPassword(false);
    }
  };

  const previewColor = /^#[0-9A-Fa-f]{6}$/.test(avatarColor) ? avatarColor : '#6366F1';
  const tabs: { id: SettingsTab; label: string; icon: typeof User }[] = [
    { id: 'profile', label: 'Profile', icon: User },
    { id: 'preferences', label: 'Editor & AI', icon: Sliders },
    { id: 'password', label: 'Password', icon: KeyRound },
  ];

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Account Settings"
      description="Manage your profile identity, inline AI suggestion preferences, and account password."
      maxWidthClass="max-w-[460px]"
    >
      <div className="space-y-4">
        <div
          role="tablist"
          aria-label="Account setting sections"
          className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-[var(--surface-base)] border border-[var(--border-hairline)]"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                className={`flex items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12px] font-medium transition-mechanical cursor-pointer ${
                  selected
                    ? 'bg-[var(--surface-hover)] text-[var(--text-primary)] border border-white/[0.08]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent'
                }`}
              >
                <Icon className="w-3.5 h-3.5" strokeWidth={1.5} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {activeTab === 'profile' && (
          <form
            method="POST"
            aria-labelledby={profileHeadingId}
            onSubmit={handleSaveProfile}
            className="space-y-4"
            noValidate
          >
            <h2 id={profileHeadingId} className="sr-only">
              Profile Details
            </h2>

            <GlassPanel className="p-3 flex items-center gap-3">
              <div
                aria-hidden="true"
                className="w-10 h-10 rounded-full border border-white/[0.18] flex items-center justify-center text-[13px] font-mono font-semibold text-white shrink-0"
                style={{ backgroundColor: previewColor }}
              >
                {getInitials(name || user?.name || 'DS')}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-[var(--text-primary)] truncate">
                  {name.trim() || user?.name || 'Developer'}
                </p>
                <p className="text-[11px] font-mono text-[var(--text-muted)] truncate">
                  {user?.email}
                </p>
              </div>
            </GlassPanel>

            <FormField
              id={nameInputId}
              label="Display Name"
              hint="2 to 50 characters, shown to collaborators and in commit history."
              error={profileError && profileError.includes('Display name') ? profileError : null}
              required
            >
              <TextInput
                id={nameInputId}
                name="name"
                type="text"
                autoComplete="name"
                minLength={2}
                maxLength={50}
                required
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (profileError) setProfileError(null);
                  if (profileStatus) setProfileStatus(null);
                }}
                placeholder="Your display name"
                hasError={Boolean(profileError)}
              />
            </FormField>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor={colorInputId}
                  className="block text-[12px] font-medium text-[var(--text-secondary)]"
                >
                  Avatar &amp; Cursor Colour
                </label>
                <span className="text-[11px] font-mono text-[var(--text-muted)]">
                  {previewColor.toUpperCase()}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Preset colours">
                {ACCOUNT_AVATAR_PALETTE.map((hex) => {
                  const selected = avatarColor.toUpperCase() === hex.toUpperCase();
                  return (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => {
                        setAvatarColor(hex);
                        if (profileError) setProfileError(null);
                        if (profileStatus) setProfileStatus(null);
                      }}
                      aria-label={`Select colour ${hex}`}
                      aria-pressed={selected}
                      className={`w-7 h-7 rounded-full border transition-mechanical flex items-center justify-center cursor-pointer ${
                        selected
                          ? 'border-white ring-2 ring-[var(--accent-primary)] scale-105'
                          : 'border-white/[0.15] hover:scale-105'
                      }`}
                      style={{ backgroundColor: hex }}
                    >
                      {selected && <Check className="w-3.5 h-3.5 text-white" strokeWidth={2.5} />}
                    </button>
                  );
                })}
              </div>

              <TextInput
                id={colorInputId}
                name="avatarColor"
                type="text"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={7}
                value={avatarColor}
                onChange={(e) => {
                  setAvatarColor(e.target.value);
                  if (profileError) setProfileError(null);
                }}
                placeholder="#6366F1"
              />
            </div>

            {profileError && !profileError.includes('Display name') && (
              <p role="alert" className="text-[12px] text-[#fca5a5]">
                {profileError}
              </p>
            )}
            {profileStatus && (
              <p role="status" className="text-[12px] text-[#86efac]">
                {profileStatus}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <GlassButton type="button" variant="ghost" onClick={onClose}>
                Close
              </GlassButton>
              <GlassButton type="submit" variant="primary" loading={savingProfile}>
                Save Profile
              </GlassButton>
            </div>
          </form>
        )}

        {activeTab === 'preferences' && (
          <form
            method="POST"
            aria-labelledby={prefsHeadingId}
            onSubmit={handleSavePreferences}
            className="space-y-4"
          >
            <h2 id={prefsHeadingId} className="sr-only">
              Editor and AI Preferences
            </h2>

            <GlassPanel className="p-3.5 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <label
                    htmlFor={switchId}
                    className="block text-[13px] font-medium text-[var(--text-primary)] cursor-pointer"
                  >
                    Inline AI Code Suggestions
                  </label>
                  <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
                    Show ghost text completions automatically while typing in writable editors.
                  </p>
                </div>
                <input
                  id={switchId}
                  name="aiSuggestions"
                  type="checkbox"
                  role="switch"
                  aria-checked={aiSuggestions}
                  {...({ switch: '' } as Record<string, string>)}
                  checked={aiSuggestions}
                  onChange={(e) => {
                    setAiSuggestions(e.target.checked);
                    if (prefsStatus) setPrefsStatus(null);
                  }}
                  className="h-5 w-9 shrink-0 cursor-pointer accent-[var(--accent-primary)] rounded"
                />
              </div>

              <div className="pt-3 border-t border-[var(--border-hairline)] space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor={delayId}
                    className="block text-[13px] font-medium text-[var(--text-primary)]"
                  >
                    Suggestion Trigger Delay
                  </label>
                  <span className="text-[12px] font-mono tabular-nums text-[var(--text-secondary)]">
                    {suggestionDelayMs} ms
                  </span>
                </div>
                <input
                  id={delayId}
                  name="suggestionDelayMs"
                  type="range"
                  min={200}
                  max={2000}
                  step={50}
                  value={suggestionDelayMs}
                  onChange={(e) => {
                    setSuggestionDelayMs(Number(e.target.value));
                    if (prefsStatus) setPrefsStatus(null);
                  }}
                  className="w-full cursor-pointer accent-[var(--accent-primary)]"
                />
                <div className="flex items-center justify-between text-[11px] font-mono text-[var(--text-muted)]">
                  <span>200 ms (Faster)</span>
                  <span>2000 ms (Calmer)</span>
                </div>
              </div>
            </GlassPanel>

            {prefsError && (
              <p role="alert" className="text-[12px] text-[#fca5a5]">
                {prefsError}
              </p>
            )}
            {prefsStatus && (
              <p role="status" className="text-[12px] text-[#86efac]">
                {prefsStatus}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <GlassButton type="button" variant="ghost" onClick={onClose}>
                Close
              </GlassButton>
              <GlassButton type="submit" variant="primary" loading={savingPrefs}>
                Save Preferences
              </GlassButton>
            </div>
          </form>
        )}

        {activeTab === 'password' && (
          <form
            method="POST"
            aria-labelledby={passwordHeadingId}
            onSubmit={handleChangePassword}
            className="space-y-4"
            noValidate
          >
            <h2 id={passwordHeadingId} className="sr-only">
              Change Password
            </h2>

            <FormField id={currentPwId} label="Current Password" required>
              <TextInput
                id={currentPwId}
                name="currentPassword"
                type={showCurrentPw ? 'text' : 'password'}
                autoComplete="current-password"
                required
                value={currentPassword}
                onChange={(e) => {
                  setCurrentPassword(e.target.value);
                  if (passwordError) setPasswordError(null);
                  if (passwordStatus) setPasswordStatus(null);
                }}
                placeholder="Enter current password"
                trailingAction={
                  <button
                    type="button"
                    aria-pressed={showCurrentPw}
                    aria-label={showCurrentPw ? 'Hide current password' : 'Show current password'}
                    onClick={() => setShowCurrentPw((v) => !v)}
                    className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {showCurrentPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                }
              />
            </FormField>

            <FormField
              id={newPwId}
              label="New Password"
              hint="8–72 characters with at least one letter and one number."
              required
            >
              <TextInput
                id={newPwId}
                name="newPassword"
                type={showNewPw ? 'text' : 'password'}
                autoComplete="new-password"
                minLength={8}
                maxLength={72}
                required
                value={newPassword}
                onChange={(e) => {
                  setNewPassword(e.target.value);
                  if (passwordError) setPasswordError(null);
                  if (passwordStatus) setPasswordStatus(null);
                }}
                placeholder="Enter new password"
                trailingAction={
                  <button
                    type="button"
                    aria-pressed={showNewPw}
                    aria-label={showNewPw ? 'Hide new password' : 'Show new password'}
                    onClick={() => setShowNewPw((v) => !v)}
                    className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {showNewPw ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                }
              />
            </FormField>

            {passwordError && (
              <p role="alert" className="text-[12px] text-[#fca5a5]">
                {passwordError}
              </p>
            )}
            {passwordStatus && (
              <p role="status" className="text-[12px] text-[#86efac]">
                {passwordStatus}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <GlassButton type="button" variant="ghost" onClick={onClose}>
                Close
              </GlassButton>
              <GlassButton type="submit" variant="primary" loading={savingPassword}>
                Update Password
              </GlassButton>
            </div>
          </form>
        )}

        {onSignOut && (
          <div className="pt-3 border-t border-[var(--border-hairline)] flex items-center justify-between">
            <span className="text-[11px] text-[var(--text-muted)]">
              Signed in as {user?.email}
            </span>
            <GlassButton
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                onClose();
                onSignOut();
              }}
              className="text-[var(--text-secondary)] hover:text-[#fca5a5]"
            >
              <LogOut className="w-3.5 h-3.5" strokeWidth={1.5} />
              <span>Sign out</span>
            </GlassButton>
          </div>
        )}
      </div>
    </Dialog>
  );
}
