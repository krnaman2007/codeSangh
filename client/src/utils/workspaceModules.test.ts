import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWorkspaceModuleUrl,
  getWorkspaceModuleRoleAccess,
  isWorkspaceModuleEnabled,
} from './workspaceModules';

test('buildWorkspaceModuleUrl builds stable deep links per module', () => {
  assert.equal(buildWorkspaceModuleUrl('proj-1', 'git'), '/project/proj-1?panel=git');
  assert.equal(buildWorkspaceModuleUrl('proj-1', 'debug'), '/project/proj-1?panel=debug');
  assert.equal(buildWorkspaceModuleUrl('proj-1', 'voice'), '/project/proj-1?panel=voice');
  assert.equal(buildWorkspaceModuleUrl('proj-1', 'ai'), '/project/proj-1?panel=ai');
});

test('isWorkspaceModuleEnabled respects feature flags independently', () => {
  const flags = { git: false, debug: true, voice: false, aiAssistant: true };
  assert.equal(isWorkspaceModuleEnabled('git', flags), false);
  assert.equal(isWorkspaceModuleEnabled('debug', flags), true);
  assert.equal(isWorkspaceModuleEnabled('voice', flags), false);
  assert.equal(isWorkspaceModuleEnabled('ai', flags), true);
});

test('getWorkspaceModuleRoleAccess reflects owner, editor, and viewer permissions accurately', () => {
  assert.equal(getWorkspaceModuleRoleAccess('git', 'owner').readOnly, false);
  assert.equal(getWorkspaceModuleRoleAccess('debug', 'editor').readOnly, false);
  assert.equal(getWorkspaceModuleRoleAccess('ai', 'editor').readOnly, false);

  const viewerGit = getWorkspaceModuleRoleAccess('git', 'viewer');
  assert.equal(viewerGit.allowed, true);
  assert.equal(viewerGit.readOnly, true);
  assert.equal(viewerGit.badgeText, 'Read-only');

  const viewerDebug = getWorkspaceModuleRoleAccess('debug', 'viewer');
  assert.equal(viewerDebug.allowed, true);
  assert.equal(viewerDebug.readOnly, true);
  assert.equal(viewerDebug.badgeText, 'Observing');

  const viewerAi = getWorkspaceModuleRoleAccess('ai', 'viewer');
  assert.equal(viewerAi.allowed, true);
  assert.equal(viewerAi.readOnly, true);
  assert.equal(viewerAi.badgeText, 'Ask-only');

  const viewerVoice = getWorkspaceModuleRoleAccess('voice', 'viewer');
  assert.equal(viewerVoice.allowed, true);
  assert.equal(viewerVoice.readOnly, false);
});
