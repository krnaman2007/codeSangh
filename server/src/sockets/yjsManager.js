import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import prisma from '../db/prisma.js';
import env from '../config/env.js';
import { LIMITS } from '../constants/limits.js';

const DEBOUNCE_MS = parseInt(process.env.YJS_PERSIST_DEBOUNCE_MS, 10) || 2000;
const DESTROY_GRACE_MS = 30_000;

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

class ServerYjsManager {
  constructor() {
    /** @type {Map<string, { doc: Y.Doc, projectId: string, dirtyTimer: NodeJS.Timeout|null, destroyTimer: NodeJS.Timeout|null, lastUserId: string|null }>} */
    this.docs = new Map();
  }

  /**
   * Loads a file's Y.Doc from memory or seeds it from PostgreSQL (yjsState or content).
   */
  async getOrLoadDoc(fileId) {
    const existing = this.docs.get(fileId);
    if (existing) {
      if (existing.destroyTimer) {
        clearTimeout(existing.destroyTimer);
        existing.destroyTimer = null;
      }
      return existing;
    }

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
      lastUserId: null,
    };
    this.docs.set(fileId, entry);
    return entry;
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
    Y.applyUpdate(entry.doc, bytes, origin);

    const text = entry.doc.getText('monaco').toString();
    if (Buffer.byteLength(text, 'utf8') > LIMITS.FILE_CONTENT_MAX_BYTES) {
      return { ok: false, code: 'FILE_TOO_LARGE', message: 'File exceeds 1 MB limit' };
    }

    return { ok: true, entry };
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
    }, DEBOUNCE_MS);
  }

  async persistNow(fileId, userId = null) {
    const entry = this.docs.get(fileId);
    if (!entry) return;

    if (entry.dirtyTimer) {
      clearTimeout(entry.dirtyTimer);
      entry.dirtyTimer = null;
    }

    const content = entry.doc.getText('monaco').toString();
    const size = Buffer.byteLength(content, 'utf8');
    const yjsState = Buffer.from(Y.encodeStateAsUpdate(entry.doc));

    try {
      await prisma.$transaction([
        prisma.fileNode.update({
          where: { id: fileId },
          data: {
            content,
            yjsState,
            size,
            ...(userId ? { lastModifiedById: userId } : {}),
          },
        }),
        prisma.project.update({
          where: { id: entry.projectId },
          data: { updatedAt: new Date() },
        }),
      ]);
    } catch {
      // File may have been deleted concurrently
    }
  }

  async applyExternalContent(fileId, nextContent, origin = 'rest-save') {
    const entry = this.docs.get(fileId);
    if (!entry) return null;

    const yText = entry.doc.getText('monaco');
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
    return diffUpdate;
  }

  async handleRoomEmpty(fileId) {
    const entry = this.docs.get(fileId);
    if (!entry) return;

    await this.persistNow(fileId, entry.lastUserId);

    if (entry.destroyTimer) clearTimeout(entry.destroyTimer);
    entry.destroyTimer = setTimeout(() => {
      const current = this.docs.get(fileId);
      if (current) {
        current.doc.destroy();
        this.docs.delete(fileId);
      }
    }, DESTROY_GRACE_MS);
    entry.destroyTimer.unref?.();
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
