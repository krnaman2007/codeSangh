import { Bug, Eye, Loader2, Lock, Pause, WifiOff } from 'lucide-react';
import type { DebugUnsafeChoiceReason, TopBarDebugState } from '../../utils/debugControl';
import { Dialog, GlassButton, Tooltip } from '../ui';

interface TopBarDebugButtonProps {
  state: TopBarDebugState;
  onClick: () => void;
}

export function TopBarDebugButton({ state, onClick }: TopBarDebugButtonProps) {
  if (!state.visible) return null;

  const toneClass =
    state.kind === 'paused' || state.kind === 'observing'
      ? 'border-[var(--state-warning-border)] bg-[var(--state-warning-bg)] text-[#fde047] hover:bg-[var(--state-warning-bg)]'
      : state.kind === 'running'
        ? 'border-[var(--state-success-border)] bg-[var(--state-success-bg)] text-[#86efac] hover:bg-[var(--state-success-bg)]'
        : state.kind === 'disconnected'
          ? 'border-[var(--state-danger-border)] bg-[var(--state-danger-bg)] text-[#fca5a5] hover:bg-[var(--state-danger-bg)]'
          : '';

  return (
    <Tooltip label={state.tooltip} side="bottom">
      <GlassButton
        variant="glass"
        size="sm"
        disabled={state.disabled}
        loading={state.kind === 'starting'}
        onClick={onClick}
        aria-label={state.ariaLabel}
        aria-pressed={state.hasActiveSession}
        className={toneClass}
      >
        {state.kind === 'starting' ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.75} />
        ) : state.kind === 'paused' ? (
          <Pause className="w-3.5 h-3.5" strokeWidth={1.75} />
        ) : state.kind === 'observing' ? (
          <Eye className="w-3.5 h-3.5" strokeWidth={1.75} />
        ) : state.kind === 'disconnected' ? (
          <WifiOff className="w-3.5 h-3.5" strokeWidth={1.75} />
        ) : state.kind === 'permission-denied' ? (
          <Lock className="w-3.5 h-3.5" strokeWidth={1.75} />
        ) : (
          <Bug className="w-3.5 h-3.5" strokeWidth={1.75} />
        )}
        <span className="hidden sm:inline">{state.label}</span>
      </GlassButton>
    </Tooltip>
  );
}

interface DebugStartChoiceDialogProps {
  reason: DebugUnsafeChoiceReason;
  fileName?: string | null;
  onClose: () => void;
  onReconnect: () => void;
  onStartAnyway: () => void;
  onSaveAndStart: () => void;
}

export function DebugStartChoiceDialog({
  reason,
  fileName,
  onClose,
  onReconnect,
  onStartAnyway,
  onSaveAndStart,
}: DebugStartChoiceDialogProps) {
  return (
    <Dialog
      open={reason !== null}
      onClose={onClose}
      title={
        reason === 'disconnected'
          ? 'Debug socket is disconnected'
          : reason === 'save-error'
            ? 'File save failed — start debug anyway?'
            : 'Unsaved changes before debugging'
      }
      description={
        reason === 'disconnected'
          ? 'Realtime collaboration and live DAP events are disconnected. You can reconnect first, or start a debug session anyway.'
          : fileName
            ? `${fileName} has ${
                reason === 'save-error'
                  ? 'an unsaved edit due to a previous save error'
                  : 'unsaved changes'
              }. Save before starting the debug session so breakpoints and lines match your latest code.`
            : 'Save your changes before starting the debug session.'
      }
      maxWidthClass="max-w-[440px]"
    >
      <div className="flex flex-wrap items-center justify-end gap-2 pt-3">
        <GlassButton variant="ghost" onClick={onClose}>
          Cancel
        </GlassButton>
        {reason === 'disconnected' ? (
          <>
            <GlassButton variant="glass" onClick={onReconnect}>
              Reconnect
            </GlassButton>
            <GlassButton variant="primary" autoFocus onClick={onStartAnyway}>
              Start Anyway
            </GlassButton>
          </>
        ) : (
          <>
            <GlassButton variant="glass" onClick={onStartAnyway}>
              Start Without Saving
            </GlassButton>
            <GlassButton variant="primary" autoFocus onClick={onSaveAndStart}>
              Save &amp; Start Debug
            </GlassButton>
          </>
        )}
      </div>
    </Dialog>
  );
}
