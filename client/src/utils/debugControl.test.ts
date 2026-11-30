import test from 'node:test';
import assert from 'node:assert/strict';
import type { ApiDebugSession } from '../api/debug.api';
import { resolveTopBarDebugState } from './debugControl';

const sampleFile = { id: 'f1', name: 'main.js', language: 'javascript' };

function makeSession(overrides: Partial<ApiDebugSession> = {}): ApiDebugSession {
  return {
    id: 'dbg-1',
    projectId: 'p1',
    fileId: 'f1',
    startedById: 'u1',
    language: 'javascript',
    debugAdapter: 'js-debug',
    status: 'running',
    breakpoints: [],
    currentLine: null,
    variables: {},
    callStack: [],
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

test('resolveTopBarDebugState covers feature flag, no file, unavailable file type, and permission denied', () => {
  const hidden = resolveTopBarDebugState({
    featureEnabled: false,
    canDebug: true,
    activeFile: sampleFile,
    activeLanguageDebuggable: true,
    debugSession: {
      session: null,
      displayedStatus: null,
      displayedLine: null,
      isDisconnected: false,
      startPending: false,
      isLoadingSession: false,
    },
  });
  assert.equal(hidden.visible, false);
  assert.equal(hidden.disabled, true);

  const noFile = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: true,
    activeFile: null,
    activeLanguageDebuggable: false,
    debugSession: {
      session: null,
      displayedStatus: null,
      displayedLine: null,
      isDisconnected: false,
      startPending: false,
      isLoadingSession: false,
    },
  });
  assert.equal(noFile.kind, 'no-file');
  assert.equal(noFile.disabled, true);

  const htmlFile = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: true,
    activeFile: { id: 'f-html', name: 'index.html', language: 'html' },
    activeLanguageDebuggable: false,
    debugSession: {
      session: null,
      displayedStatus: null,
      displayedLine: null,
      isDisconnected: false,
      startPending: false,
      isLoadingSession: false,
    },
  });
  assert.equal(htmlFile.kind, 'unavailable-file');
  assert.equal(htmlFile.disabled, true);
  assert.ok(htmlFile.tooltip.includes('index.html (html)'));

  const viewerDenied = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: false,
    permissionDenialReason: 'Viewers cannot debug.',
    activeFile: sampleFile,
    activeLanguageDebuggable: true,
    debugSession: {
      session: null,
      displayedStatus: null,
      displayedLine: null,
      isDisconnected: false,
      startPending: false,
      isLoadingSession: false,
    },
  });
  assert.equal(viewerDenied.kind, 'permission-denied');
  assert.equal(viewerDenied.disabled, true);
  assert.equal(viewerDenied.tooltip, 'Viewers cannot debug.');
});

test('resolveTopBarDebugState covers starting, running, paused, viewer observation, disconnected, and unsafe dirty states', () => {
  const starting = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: true,
    activeFile: sampleFile,
    activeLanguageDebuggable: true,
    debugSession: {
      session: null,
      displayedStatus: null,
      displayedLine: null,
      isDisconnected: false,
      startPending: true,
      isLoadingSession: false,
    },
  });
  assert.equal(starting.kind, 'starting');
  assert.equal(starting.label, 'Starting…');
  assert.equal(starting.disabled, true);

  const running = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: true,
    activeFile: sampleFile,
    activeLanguageDebuggable: true,
    debugSession: {
      session: makeSession({ status: 'running' }),
      displayedStatus: 'running',
      displayedLine: null,
      isDisconnected: false,
      startPending: false,
      isLoadingSession: false,
    },
  });
  assert.equal(running.kind, 'running');
  assert.equal(running.hasActiveSession, true);
  assert.equal(running.disabled, false);
  assert.equal(running.tooltip.includes('(F5)'), false);

  const paused = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: true,
    activeFile: sampleFile,
    activeLanguageDebuggable: true,
    debugSession: {
      session: makeSession({ status: 'paused', currentLine: 14 }),
      displayedStatus: 'paused',
      displayedLine: 14,
      isDisconnected: false,
      startPending: false,
      isLoadingSession: false,
    },
  });
  assert.equal(paused.kind, 'paused');
  assert.equal(paused.label, 'Paused · L14');
  assert.equal(paused.disabled, false);

  const viewerObserving = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: false,
    activeFile: sampleFile,
    activeLanguageDebuggable: true,
    debugSession: {
      session: makeSession({ status: 'running' }),
      displayedStatus: 'running',
      displayedLine: null,
      isDisconnected: false,
      startPending: false,
      isLoadingSession: false,
    },
  });
  assert.equal(viewerObserving.kind, 'observing');
  assert.equal(viewerObserving.disabled, false);
  assert.equal(viewerObserving.hasActiveSession, true);

  const disconnectedNoSession = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: true,
    activeFile: sampleFile,
    activeLanguageDebuggable: true,
    debugSession: {
      session: null,
      displayedStatus: null,
      displayedLine: null,
      isDisconnected: true,
      startPending: false,
      isLoadingSession: false,
    },
  });
  assert.equal(disconnectedNoSession.kind, 'disconnected');
  assert.equal(disconnectedNoSession.unsafeChoiceReason, 'disconnected');
  assert.equal(disconnectedNoSession.disabled, false);

  const dirtyReady = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: true,
    activeFile: sampleFile,
    activeLanguageDebuggable: true,
    activeFileSaveState: 'dirty',
    debugSession: {
      session: null,
      displayedStatus: null,
      displayedLine: null,
      isDisconnected: false,
      startPending: false,
      isLoadingSession: false,
    },
  });
  assert.equal(dirtyReady.kind, 'ready');
  assert.equal(dirtyReady.unsafeChoiceReason, 'unsaved-changes');
  assert.equal(dirtyReady.tooltip.includes('(F5)'), false);

  const cleanReady = resolveTopBarDebugState({
    featureEnabled: true,
    canDebug: true,
    activeFile: sampleFile,
    activeLanguageDebuggable: true,
    activeFileSaveState: 'saved',
    debugSession: {
      session: null,
      displayedStatus: null,
      displayedLine: null,
      isDisconnected: false,
      startPending: false,
      isLoadingSession: false,
    },
  });
  assert.equal(cleanReady.kind, 'ready');
  assert.equal(cleanReady.unsafeChoiceReason, null);
  assert.ok(cleanReady.tooltip.includes('(F5)'));
});
