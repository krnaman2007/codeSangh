import path from 'path';
import {
  getProjectTree,
  findNodeById,
  createFolder as createFolderRepo,
  createFile as createFileRepo,
  updateFileContent as updateFileContentRepo,
  renameNode as renameNodeRepo,
  moveNode as moveNodeRepo,
  changeFileLanguage as changeFileLanguageRepo,
  deleteNodeWithDescendants as deleteNodeRepo,
} from '../repositories/node.repo.js';
import { LIMITS } from '../constants/limits.js';
import { getLanguageByKey, isValidLanguageKey } from '../constants/languages.js';
import { emitTreeEvent } from '../sockets/index.js';
import { yjsManager } from '../sockets/yjsManager.js';
import { cleanupDeletedNodes } from '../services/cleanup.service.js';
import { computeNodePath } from '../utils/treeUtils.js';
import { sendSuccess } from '../utils/respond.js';
import ApiError from '../utils/ApiError.js';
import asyncHandler from '../utils/asyncHandler.js';

/**
 * GET /api/v1/projects/:projectId/tree (Endpoint #16)
 * Flat list of all folders and files (no content) for the explorer.
 * Access: Viewer+ (Blueprint Section 7.5)
 */
export const getTree = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const nodes = await getProjectTree(projectId);

  return sendSuccess(res, { nodes }, 200);
});

/**
 * POST /api/v1/projects/:projectId/folders (Endpoint #17)
 * Create a folder. No language.
 * Access: Editor+ (Blueprint Section 7.5)
 */
export const createFolder = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  const { name, parentId } = req.body;

  // Transaction-locked creation enforces 500-node limit, depth limit, and name uniqueness atomically
  const node = await createFolderRepo({
    projectId,
    parentId,
    name,
    createdById: req.user.id,
  });

  emitTreeEvent(projectId, 'node:created', { nodeId: node.id, node }, req.user.id);

  return sendSuccess(res, { node }, 201);
});

/**
 * POST /api/v1/projects/:projectId/files (Endpoint #18)
 * Create a file. Name and language are both required.
 * Access: Editor+ (Blueprint Section 7.5)
 */
export const createFile = asyncHandler(async (req, res) => {
  const { projectId } = req.params;
  let { name, language, parentId, content } = req.body;

  // 1. Validate language from registry
  if (!isValidLanguageKey(language)) {
    throw new ApiError(400, 'LANGUAGE_NOT_SUPPORTED', `Language '${language}' is not supported`);
  }

  const langConfig = getLanguageByKey(language);

  // 2. Extension rule (Blueprint Section 7.5):
  // "If the name has no extension the server appends the language's default one (helper -> helper.py)"
  const parsedExt = path.extname(name);
  if (!parsedExt && langConfig.ext) {
    name = `${name}${langConfig.ext}`;
  }

  // 3. Transaction-locked file creation enforces 500-node limit, parent validation, and uniqueness
  const node = await createFileRepo({
    projectId,
    parentId,
    name,
    language,
    content: content || '',
    createdById: req.user.id,
  });

  emitTreeEvent(projectId, 'node:created', { nodeId: node.id, node }, req.user.id);

  return sendSuccess(res, { node }, 201);
});

/**
 * GET /api/v1/projects/:projectId/files/:fileId (Endpoint #19)
 * Open a file: returns saved language, content, size, path.
 * Access: Viewer+ (Blueprint Section 7.5)
 */
export const getFileById = asyncHandler(async (req, res) => {
  const { projectId, fileId } = req.params;

  const node = await findNodeById(fileId);
  if (!node || node.projectId !== projectId || node.type !== 'file') {
    throw new ApiError(404, 'NOT_FOUND', 'File not found');
  }

  const filePath = await computeNodePath(node, findNodeById);
  const liveContent = yjsManager.getLiveContent(fileId);
  const effectiveContent = liveContent !== null ? liveContent : node.content;

  return sendSuccess(
    res,
    {
      file: {
        id: node.id,
        name: node.name,
        path: filePath,
        language: node.language,
        content: effectiveContent,
        size: Buffer.byteLength(effectiveContent || '', 'utf8'),
        updatedAt: node.updatedAt,
      },
    },
    200
  );
});

/**
 * PUT /api/v1/projects/:projectId/files/:fileId/content (Endpoint #20)
 * Fallback / explicit save.
 * Access: Editor+ (Blueprint Section 7.5)
 */
export const updateFileContent = asyncHandler(async (req, res) => {
  const { projectId, fileId } = req.params;
  const { content } = req.body;

  const node = await findNodeById(fileId);
  if (!node || node.projectId !== projectId || node.type !== 'file') {
    throw new ApiError(404, 'NOT_FOUND', 'File not found');
  }

  if (Buffer.byteLength(content, 'utf8') > LIMITS.FILE_CONTENT_MAX_BYTES) {
    throw new ApiError(413, 'FILE_TOO_LARGE', 'File content exceeds maximum limit of 1 MB');
  }

  const file = await updateFileContentRepo(fileId, projectId, content, req.user.id);
  const diffUpdate = await yjsManager.applyExternalContent(fileId, content);
  if (diffUpdate && global.io) {
    global.io.to(`file:${fileId}`).emit('yjs:update', {
      fileId,
      update: Array.from(diffUpdate),
    });
  }

  return sendSuccess(res, { file }, 200);
});

/**
 * PATCH /api/v1/projects/:projectId/nodes/:nodeId (Endpoint #21)
 * Rename a file or a folder.
 * Access: Editor+ (Blueprint Section 7.5)
 */
export const renameNode = asyncHandler(async (req, res) => {
  const { projectId, nodeId } = req.params;
  const { name } = req.body;

  const updatedNode = await renameNodeRepo(nodeId, projectId, name);
  emitTreeEvent(projectId, 'node:renamed', { nodeId, node: updatedNode }, req.user.id);

  return sendSuccess(res, { node: updatedNode }, 200);
});

/**
 * PATCH /api/v1/projects/:projectId/nodes/:nodeId/move (Endpoint #22)
 * Move a file or folder to another folder.
 * Access: Editor+ (Blueprint Section 7.5)
 */
export const moveNode = asyncHandler(async (req, res) => {
  const { projectId, nodeId } = req.params;
  const { parentId } = req.body;

  const movedNode = await moveNodeRepo(nodeId, projectId, parentId);
  emitTreeEvent(projectId, 'node:moved', { nodeId, node: movedNode }, req.user.id);

  return sendSuccess(res, { node: movedNode }, 200);
});

/**
 * PATCH /api/v1/projects/:projectId/files/:fileId/language (Endpoint #23)
 * Change file language.
 * Access: Editor+ (Blueprint Section 7.5)
 */
export const changeFileLanguage = asyncHandler(async (req, res) => {
  const { projectId, fileId } = req.params;
  const { language } = req.body;

  const node = await findNodeById(fileId);
  if (!node || node.projectId !== projectId || node.type !== 'file') {
    throw new ApiError(404, 'NOT_FOUND', 'File not found');
  }

  if (!isValidLanguageKey(language)) {
    throw new ApiError(400, 'LANGUAGE_NOT_SUPPORTED', `Language '${language}' is not supported`);
  }

  const updatedNode = await changeFileLanguageRepo(fileId, projectId, language);
  emitTreeEvent(projectId, 'file:language', { nodeId: fileId, node: updatedNode }, req.user.id);

  return sendSuccess(res, { node: updatedNode }, 200);
});

/**
 * DELETE /api/v1/projects/:projectId/nodes/:nodeId (Endpoint #24)
 * Delete a file or a folder (recursive).
 * Access: Editor+ (Blueprint Section 7.5)
 */
export const deleteNode = asyncHandler(async (req, res) => {
  const { projectId, nodeId } = req.params;

  const node = await findNodeById(nodeId);
  if (!node || node.projectId !== projectId) {
    throw new ApiError(404, 'NOT_FOUND', 'Node not found');
  }

  const deletedIds = await deleteNodeRepo(nodeId, projectId);
  await cleanupDeletedNodes(projectId, deletedIds);
  emitTreeEvent(projectId, 'node:deleted', { nodeId, deletedIds }, req.user.id);

  return sendSuccess(res, { deletedIds }, 200);
});
