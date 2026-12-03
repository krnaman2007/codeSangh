import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import prisma from '../db/prisma.js';
import { LIMITS } from '../constants/limits.js';
import { SOCKET_EVENTS } from './contracts.js';

function getDebounceMs() {
  const parsed = parseInt(process.env.YJS_PERSIST_DEBOUNCE_MS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 2000;
}

function getDestroyGraceMs() {
  const parsed = parseInt(process.env.YJS_DESTROY_GRACE_MS, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30_000;
}

export function extractAwarenessClientIds(updateBytes) {
  const clientIds = [];
  try {
    const bytes = updateBytes instanceof Uint8Array ? updateBytes : new Uint8Array(updateBytes);
    const decoder = decoding.createDecoder(bytes);
    const len = decoding.readVarUint(decoder);
    for (let i = 0; i < len; i++) {
      const clientId = decoding.readVarUint(decoder);
      decoding.readVarUint(decoder); // clock
      decoding.readVarString(decoder); // JSON state
      clientIds.push(clientId);
    }
  } catch {
    // Ignore malformed optional inspection
  }
  return clientIds;
}

export function createAwarenessRemovalUpdate(clientIds) {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, clientIds.length);
  for (const clientId of clientIds) {
    encoding.writeVarUint(encoder, clientId);
    encoding.writeVarUint(encoder, Math.floor(Date.now() / 1000) + 1);
    encoding.writeVarString(encoder, 'null');
  }
  return encoding.toUint8Array(encoder);
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const MAX_AWARENESS_ENTRIES = 32;
const MAX_AWARENESS_STATE_BYTES = 16 * 1024;
const MAX_CLIENTS_PER_SOCKET_PER_FILE = 8;

export function validateAndSanitizeAwarenessUpdate(
  updateBytes,
  { fileId, socketId, user, ownersMap }
) {
  const bytes = updateBytes instanceof Uint8Array ? updateBytes : new Uint8Array(updateBytes);
  let len = 0;
  const entries = [];
  try {
    const decoder = decoding.createDecoder(bytes);
    len = decoding.readVarUint(decoder);
    if (!Number.isInteger(len) || len < 1 || len > MAX_AWARENESS_ENTRIES) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Awareness update must contain between 1 and 32 entries',
      };
    }
    for (let i = 0; i < len; i++) {
      const clientId = decoding.readVarUint(decoder);
      const clock = decoding.readVarUint(decoder);
      const stateStr = decoding.readVarString(decoder);
      entries.push({ clientId, clock, stateStr });
    }
  } catch {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: 'Malformed awareness update payload',
    };
  }

  let fileOwners = ownersMap?.get(fileId);
  if (!fileOwners && ownersMap) {
    fileOwners = new Map();
    ownersMap.set(fileId, fileOwners);
  }

  let existingOwnedForSocket = 0;
  if (fileOwners) {
    for (const owner of fileOwners.values()) {
      if (owner.socketId === socketId) existingOwnedForSocket += 1;
    }
  }
  const newlyClaimedIds = new Set();
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, entries.length);

  const addedClientIds = [];
  const removedClientIds = [];

  for (const { clientId, clock, stateStr } of entries) {
    if (Buffer.byteLength(stateStr, 'utf8') > MAX_AWARENESS_STATE_BYTES) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Awareness state payload exceeds size limit',
      };
    }

    const existingOwner = fileOwners?.get(clientId);
    if (existingOwner && existingOwner.socketId !== socketId) {
      return {
        ok: false,
        code: 'FORBIDDEN',
        message: 'Cannot claim or modify another collaborator cursor ID',
      };
    }

    let parsedState = null;
    try {
      parsedState = JSON.parse(stateStr);
    } catch {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Awareness state must be valid JSON',
      };
    }

    if (parsedState === null) {
      encoding.writeVarUint(encoder, clientId);
      encoding.writeVarUint(encoder, clock);
      encoding.writeVarString(encoder, 'null');
      removedClientIds.push(clientId);
      continue;
    }

    if (typeof parsedState !== 'object' || Array.isArray(parsedState)) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Awareness state must be a JSON object or null',
      };
    }

    if (parsedState.user !== undefined) {
      if (
        typeof parsedState.user !== 'object' ||
        parsedState.user === null ||
        Array.isArray(parsedState.user)
      ) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Awareness user metadata must be an object',
        };
      }
      if (
        parsedState.user.id !== undefined &&
        String(parsedState.user.id) !== String(user.id)
      ) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          message: 'Cannot impersonate another user in awareness state',
        };
      }
    }

    if (!existingOwner && !newlyClaimedIds.has(clientId)) {
      if (existingOwnedForSocket + newlyClaimedIds.size >= MAX_CLIENTS_PER_SOCKET_PER_FILE) {
        return {
          ok: false,
          code: 'FORBIDDEN',
          message: 'Too many awareness client IDs claimed on this socket',
        };
      }
      newlyClaimedIds.add(clientId);
    }

    const safeColor =
      typeof parsedState.user?.color === 'string' && HEX_COLOR_RE.test(parsedState.user.color)
        ? parsedState.user.color
        : user.avatarColor || '#818CF8';

    const sanitizedState = {
      ...parsedState,
      user: {
        id: user.id,
        name: user.name,
        color: safeColor,
      },
    };

    encoding.writeVarUint(encoder, clientId);
    encoding.writeVarUint(encoder, clock);
    encoding.writeVarString(encoder, JSON.stringify(sanitizedState));
    addedClientIds.push(clientId);
  }

  if (fileOwners) {
    for (const cid of addedClientIds) {
      fileOwners.set(cid, { socketId, userId: user.id });
    }
    for (const cid of removedClientIds) {
      fileOwners.delete(cid);
    }
  }

  return {
    ok: true,
    sanitizedUpdate: encoding.toUint8Array(encoder),
    clientIds: addedClientIds,
    removedClientIds,
  };
}

class ServerYjsManager {
  constructor() {
    /**
     * @type {Map<string, {
     *   doc: Y.Doc,
     *   projectId: string,
     *   dirtyTimer: NodeJS.Timeout | null,
     *   destroyTimer: NodeJS.Timeout | null,
     *   persistingPromise: Promise<void> | null,
     *   lastUserId: string | null,
     *   revision: number,
     *   dirty: boolean,
     *   touchSeq: number,
     * }>}
     */
    this.docs = new Map();
    /** @type {Map<string, Promise<any>>} */
    this.loadingDocs = new Map();
  }

  /**
   * Loads a file's server-owned Y.Doc from memory or seeds it once from PostgreSQL
   * (`yjsState` if present, else `content`). Concurrent calls coalesce on one Promise.
   */
  async getOrLoadDoc(fileId) {
    const existing = this.docs.get(fileId);
    if (existing) {
      if (existing.destroyTimer) {
        clearTimeout(existing.destroyTimer);
        existing.destroyTimer = null;
      }
      existing.touchSeq += 1;
      return existing;
    }

    if (this.loadingDocs.has(fileId)) {
      const loaded = await this.loadingDocs.get(fileId);
      if (loaded) {
        if (loaded.destroyTimer) {
          clearTimeout(loaded.destroyTimer);
          loaded.destroyTimer = null;
        }
        loaded.touchSeq += 1;
      }
      return loaded;
    }

    const loadPromise = (async () => {
      const file = await prisma.fileNode.findUnique({
        where: { id: fileId },
        select: {
          id: true,
          projectId: true,
          type: true,
          content: true,
          yjsState: true,
        },
      });

      if (!file || file.type !== 'file') {
        return null;
      }

      const doc = new Y.Doc();
      if (file.yjsState && file.yjsState.length > 0) {
        Y.applyUpdate(doc, new Uint8Array(file.yjsState), 'db-load');
      } else if (file.content) {
        doc.transact(() => {
          doc.getText('monaco').insert(0, file.content);
        }, 'db-seed');
      }

      const entry = {
        doc,
        projectId: file.projectId,
        dirtyTimer: null,
        destroyTimer: null,
        persistingPromise: null,
        lastUserId: null,
        revision: 0,
        dirty: false,
        touchSeq: 1,
      };
      this.docs.set(fileId, entry);
      return entry;
    })().finally(() => {
      this.loadingDocs.delete(fileId);
    });

    this.loadingDocs.set(fileId, loadPromise);
    return loadPromise;
  }

  getLiveContent(fileId) {
    const entry = this.docs.get(fileId);
    if (!entry) return null;
    return entry.doc.getText('monaco').toString();
  }

  encodeState(fileId) {
    const entry = this.docs.get(fileId);
    if (!entry) return null;
    return Y.encodeStateAsUpdate(entry.doc);
  }

  encodeStateVector(fileId) {
    const entry = this.docs.get(fileId);
    if (!entry) return null;
    return Y.encodeStateVector(entry.doc);
  }

  encodeSyncStep2(fileId, stateVector = null) {
    const entry = this.docs.get(fileId);
    if (!entry) return null;
    if (!stateVector) {
      return Y.encodeStateAsUpdate(entry.doc);
    }
    const sv = stateVector instanceof Uint8Array ? stateVector : new Uint8Array(stateVector);
    return Y.encodeStateAsUpdate(entry.doc, sv);
  }

  async applyUpdate(fileId, updateBytes, origin = 'remote') {
    const entry = await this.getOrLoadDoc(fileId);
    if (!entry) return { ok: false, code: 'NOT_FOUND', message: 'File not found' };

    const bytes = updateBytes instanceof Uint8Array ? updateBytes : new Uint8Array(updateBytes);
    const backup = Y.encodeStateAsUpdate(entry.doc);

    let mutated = false;
    const onDocUpdate = (u) => {
      if (u && u.length > 2) {
        mutated = true;
      }
    };
    entry.doc.on('update', onDocUpdate);
    try {
      Y.applyUpdate(entry.doc, bytes, origin);
    } finally {
      entry.doc.off('update', onDocUpdate);
    }

    const text = entry.doc.getText('monaco').toString();
    if (Buffer.byteLength(text, 'utf8') > LIMITS.FILE_CONTENT_MAX_BYTES) {
      const rollbackDoc = new Y.Doc();
      Y.applyUpdate(rollbackDoc, backup, 'rollback');
      entry.doc.destroy();
      entry.doc = rollbackDoc;
      return { ok: false, code: 'FILE_TOO_LARGE', message: 'File exceeds 1 MB limit' };
    }

    if (mutated) {
      entry.revision += 1;
      entry.dirty = true;
    }

    return { ok: true, entry, changed: mutated };
  }

  schedulePersist(fileId, userId) {
    const entry = this.docs.get(fileId);
    if (!entry) return;
    if (userId) entry.lastUserId = userId;

    if (entry.dirtyTimer) {
      clearTimeout(entry.dirtyTimer);
    }

    entry.dirtyTimer = setTimeout(() => {
      entry.dirtyTimer = null;
      void this.persistNow(fileId, entry.lastUserId);
    }, getDebounceMs());
    entry.dirtyTimer.unref?.();
  }

  async persistNow(fileId, userId = null, { throwOnError = false, force = false } = {}) {
    const entry = this.docs.get(fileId);
    if (!entry) return;

    if (userId) {
      entry.lastUserId = userId;
    }

    if (entry.dirtyTimer) {
      clearTimeout(entry.dirtyTimer);
      entry.dirtyTimer = null;
    }

    if (entry.persistingPromise) {
      await entry.persistingPromise;
      const refreshed = this.docs.get(fileId);
      if (!refreshed || (!force && !refreshed.dirty)) return;
    }

    const runPersist = async () => {
      const current = this.docs.get(fileId);
      if (!current) return;

      const targetRevision = current.revision;
      const content = current.doc.getText('monaco').toString();
      const size = Buffer.byteLength(content, 'utf8');
      const yjsState = Buffer.from(Y.encodeStateAsUpdate(current.doc));
      const actorId = userId || current.lastUserId;

      try {
        const [updatedFile] = await prisma.$transaction([
          prisma.fileNode.update({
            where: { id: fileId },
            data: {
              content,
              yjsState,
              size,
              ...(actorId ? { lastModifiedById: actorId } : {}),
            },
            select: {
              id: true,
              size: true,
              updatedAt: true,
            },
          }),
          prisma.project.update({
            where: { id: current.projectId },
            data: { updatedAt: new Date() },
          }),
        ]);
        console.info(`[persistNow] saved file=${fileId} len=${content.length} by=${actorId} rev=${targetRevision}`);

        const post = this.docs.get(fileId);
        if (post) {
          if (post.revision === targetRevision) {
            post.dirty = false;
            if (global.io) {
              global.io.to(`file:${fileId}`).emit(SOCKET_EVENTS.FILE_SAVED, {
                fileId,
                size: updatedFile.size,
                updatedAt: updatedFile.updatedAt,
              });
            }
          } else {
            this.schedulePersist(fileId, post.lastUserId);
          }
        }
      } catch (err) {
        if (err?.code === 'P2025') {
          // File was deleted concurrently; stop retrying
          const post = this.docs.get(fileId);
          if (post) post.dirty = false;
          return;
        }
        console.error(`[yjsManager] persistNow failed for file ${fileId}:`, err?.message || err);
        if (throwOnError) {
          throw err;
        }
        const post = this.docs.get(fileId);
        if (post && post.dirty) {
          this.schedulePersist(fileId, post.lastUserId);
        }
      }
    };

    entry.persistingPromise = runPersist().finally(() => {
      const latest = this.docs.get(fileId);
      if (latest) {
        latest.persistingPromise = null;
      }
    });

    await entry.persistingPromise;
  }

  async flushAll() {
    const fileIds = Array.from(this.docs.keys());
    await Promise.all(
      fileIds.map(async (fileId) => {
        const entry = this.docs.get(fileId);
        if (!entry) return;
        if (entry.dirtyTimer) {
          clearTimeout(entry.dirtyTimer);
          entry.dirtyTimer = null;
        }
        if (entry.destroyTimer) {
          clearTimeout(entry.destroyTimer);
          entry.destroyTimer = null;
        }
        if (entry.dirty || entry.persistingPromise) {
          await this.persistNow(fileId, entry.lastUserId);
        }
      })
    );
  }

  async applyExternalContent(fileId, nextContent, origin = 'rest-save') {
    const entry = this.docs.get(fileId);
    if (!entry) return null;

    const yText = entry.doc.getText('monaco');
    if (yText.toString() === nextContent) {
      return null;
    }

    let diffUpdate = null;
    const capture = (u, orig) => {
      if (orig === origin) diffUpdate = u;
    };
    entry.doc.on('update', capture);
    entry.doc.transact(() => {
      if (yText.length > 0) yText.delete(0, yText.length);
      if (nextContent) yText.insert(0, nextContent);
    }, origin);
    entry.doc.off('update', capture);

    if (diffUpdate) {
      entry.revision += 1;
      entry.dirty = true;
    }
    return diffUpdate;
  }

  async handleRoomEmpty(fileId, isRoomOccupiedFn = null) {
    const entry = this.docs.get(fileId);
    if (!entry) return;

    const touchAtStart = entry.touchSeq;
    if (entry.dirtyTimer) {
      clearTimeout(entry.dirtyTimer);
      entry.dirtyTimer = null;
    }
    if (entry.dirty || entry.persistingPromise) {
      await this.persistNow(fileId, entry.lastUserId);
    }

    const current = this.docs.get(fileId);
    if (!current || current.touchSeq !== touchAtStart || isRoomOccupiedFn?.(fileId)) {
      return;
    }

    if (current.destroyTimer) clearTimeout(current.destroyTimer);
    current.destroyTimer = setTimeout(() => {
      void (async () => {
        const latest = this.docs.get(fileId);
        if (!latest) return;
        if (latest.touchSeq !== touchAtStart || isRoomOccupiedFn?.(fileId)) {
          return;
        }
        if (latest.dirty || latest.persistingPromise) {
          await this.persistNow(fileId, latest.lastUserId).catch(() => {});
          const afterPersist = this.docs.get(fileId);
          if (!afterPersist || afterPersist.dirty) {
            return;
          }
        }
        if (latest.dirtyTimer) clearTimeout(latest.dirtyTimer);
        console.info(`[evictDoc] file=${fileId} len=${latest.doc.getText('monaco').length} dirty=${latest.dirty}`);
        latest.doc.destroy();
        this.docs.delete(fileId);
      })();
    }, getDestroyGraceMs());
    current.destroyTimer.unref?.();
  }

  destroyFile(fileId) {
    const entry = this.docs.get(fileId);
    if (!entry) return;
    if (entry.dirtyTimer) clearTimeout(entry.dirtyTimer);
    if (entry.destroyTimer) clearTimeout(entry.destroyTimer);
    entry.doc.destroy();
    this.docs.delete(fileId);
  }

  destroyAll() {
    for (const fileId of Array.from(this.docs.keys())) {
      this.destroyFile(fileId);
    }
  }
}

export const yjsManager = new ServerYjsManager();
export default yjsManager;
