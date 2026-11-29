import prisma from '../db/prisma.js';
import { LIMITS } from '../constants/limits.js';
import ApiError from '../utils/ApiError.js';

/**
 * Node repository implementing Blueprint Section 5.5, 5.7 & 7.5
 * Uses row-level FOR UPDATE locking and recursive CTEs for concurrency-safe limits & tree integrity.
 */

const TREE_SELECT = {
  id: true,
  parentId: true,
  type: true,
  name: true,
  language: true,
  size: true,
  updatedAt: true,
};

/**
 * Acquires an exclusive row-level lock on the project row inside a transaction
 * so concurrent node creations and moves cannot race past the 500-node limit.
 */
async function lockProjectRow(tx, projectId) {
  const rows = await tx.$queryRaw`
    SELECT id FROM projects WHERE id = ${projectId}::uuid FOR UPDATE
  `;
  if (!rows || rows.length === 0) {
    throw new ApiError(404, 'NOT_FOUND', 'Project not found');
  }
}

/**
 * Validates that parentId belongs to projectId, is a folder, and checks its ancestor depth via recursive CTE.
 */
async function resolveParentAndDepth(tx, projectId, parentId) {
  const ancestors = await tx.$queryRaw`
    WITH RECURSIVE anc AS (
      SELECT id, project_id, type, parent_id, 1 AS depth
      FROM file_nodes
      WHERE id = ${parentId}::uuid
      UNION ALL
      SELECT fn.id, fn.project_id, fn.type, fn.parent_id, anc.depth + 1
      FROM file_nodes fn
      INNER JOIN anc ON fn.id = anc.parent_id
      WHERE anc.depth < 50
    )
    SELECT id, project_id AS "projectId", type, depth FROM anc
  `;

  if (!ancestors || ancestors.length === 0) {
    throw new ApiError(400, 'INVALID_PARENT', 'Parent folder does not exist or is not a folder');
  }

  const directParent = ancestors[0];
  if (directParent.projectId !== projectId || directParent.type !== 'folder') {
    throw new ApiError(400, 'INVALID_PARENT', 'Parent folder does not exist or is not a folder');
  }

  return ancestors;
}

/**
 * Checks whether a sibling with the same case-insensitive name exists in (projectId, parentId).
 */
async function assertUniqueSiblingName(tx, projectId, parentId, nameLower, excludeNodeId = null, conflictMsg) {
  const existing = await tx.fileNode.findFirst({
    where: {
      projectId,
      parentId: parentId || null,
      nameLower,
      ...(excludeNodeId ? { NOT: { id: excludeNodeId } } : {}),
    },
    select: { id: true },
  });

  if (existing) {
    throw new ApiError(409, 'NAME_CONFLICT', conflictMsg);
  }
}

/**
 * Fetches flat node list for explorer (Endpoint #16)
 */
export async function getProjectTree(projectId) {
  return prisma.fileNode.findMany({
    where: { projectId },
    select: TREE_SELECT,
  });
}

/**
 * Finds a node by ID
 */
export async function findNodeById(id) {
  return prisma.fileNode.findUnique({
    where: { id },
  });
}

/**
 * Checks for duplicate name inside the same parent folder (case-insensitive)
 */
export async function findNodeByName(projectId, parentId, nameLower) {
  return prisma.fileNode.findFirst({
    where: {
      projectId,
      parentId: parentId || null,
      nameLower,
    },
    select: { id: true },
  });
}

/**
 * Counts total nodes (files + folders) in a project
 */
export async function countProjectNodes(projectId) {
  return prisma.fileNode.count({
    where: { projectId },
  });
}

/**
 * Calculates depth of a node from root (root-level items have depth 1).
 */
export async function calculateNodeDepth(nodeId) {
  const rows = await prisma.$queryRaw`
    WITH RECURSIVE anc AS (
      SELECT id, parent_id, 1 AS depth
      FROM file_nodes
      WHERE id = ${nodeId}::uuid
      UNION ALL
      SELECT fn.id, fn.parent_id, anc.depth + 1
      FROM file_nodes fn
      INNER JOIN anc ON fn.id = anc.parent_id
      WHERE anc.depth < 50
    )
    SELECT MAX(depth)::int AS depth FROM anc
  `;
  return rows?.[0]?.depth || 0;
}

/**
 * Calculates height of a subtree rooted at nodeId (folder itself = height 1).
 */
export async function calculateSubtreeHeight(nodeId, client = prisma) {
  const rows = await client.$queryRaw`
    WITH RECURSIVE sub AS (
      SELECT id, type, 1 AS height
      FROM file_nodes
      WHERE id = ${nodeId}::uuid
      UNION ALL
      SELECT fn.id, fn.type, sub.height + 1
      FROM file_nodes fn
      INNER JOIN sub ON fn.parent_id = sub.id
      WHERE fn.type = 'folder' AND sub.height < 50
    )
    SELECT MAX(height)::int AS height FROM sub
  `;
  return rows?.[0]?.height || 1;
}

/**
 * Creates a folder node inside a locked transaction (Blueprint Section 5.0, 5.5 & 7.5)
 */
export async function createFolder({ projectId, parentId = null, name, createdById = null }) {
  const normalizedParentId = parentId || null;
  const nameLower = name.toLowerCase();

  return prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, projectId);

    const totalNodes = await tx.fileNode.count({ where: { projectId } });
    if (totalNodes >= LIMITS.NODES_PER_PROJECT) {
      throw new ApiError(
        409,
        'LIMIT_EXCEEDED',
        `Project node limit reached (maximum ${LIMITS.NODES_PER_PROJECT} files and folders)`
      );
    }

    if (normalizedParentId) {
      const ancestors = await resolveParentAndDepth(tx, projectId, normalizedParentId);
      const parentDepth = ancestors.reduce((max, row) => Math.max(max, Number(row.depth)), 0);
      if (parentDepth >= LIMITS.FOLDER_NESTING_DEPTH) {
        throw new ApiError(
          409,
          'LIMIT_EXCEEDED',
          `Maximum folder nesting depth of ${LIMITS.FOLDER_NESTING_DEPTH} exceeded`
        );
      }
    }

    await assertUniqueSiblingName(
      tx,
      projectId,
      normalizedParentId,
      nameLower,
      null,
      'A file or folder with this name already exists in this folder'
    );

    const folder = await tx.fileNode.create({
      data: {
        projectId,
        parentId: normalizedParentId,
        type: 'folder',
        name,
        nameLower,
        content: '',
        size: 0,
        createdById,
        lastModifiedById: createdById,
      },
      select: {
        id: true,
        parentId: true,
        type: true,
        name: true,
      },
    });

    await tx.project.update({
      where: { id: projectId },
      data: { updatedAt: new Date() },
    });

    return folder;
  });
}

/**
 * Creates a file node inside a locked transaction (Blueprint Section 5.0, 5.5 & Endpoint #18)
 */
export async function createFile({
  projectId,
  parentId = null,
  name,
  language,
  content = '',
  createdById = null,
}) {
  const normalizedParentId = parentId || null;
  const nameLower = name.toLowerCase();
  const size = Buffer.byteLength(content, 'utf8');

  return prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, projectId);

    const totalNodes = await tx.fileNode.count({ where: { projectId } });
    if (totalNodes >= LIMITS.NODES_PER_PROJECT) {
      throw new ApiError(
        409,
        'LIMIT_EXCEEDED',
        `Project node limit reached (maximum ${LIMITS.NODES_PER_PROJECT} files and folders)`
      );
    }

    if (normalizedParentId) {
      await resolveParentAndDepth(tx, projectId, normalizedParentId);
    }

    await assertUniqueSiblingName(
      tx,
      projectId,
      normalizedParentId,
      nameLower,
      null,
      'A file or folder with this name already exists in this folder'
    );

    const file = await tx.fileNode.create({
      data: {
        projectId,
        parentId: normalizedParentId,
        type: 'file',
        name,
        nameLower,
        language,
        content,
        size,
        createdById,
        lastModifiedById: createdById,
      },
      select: {
        id: true,
        parentId: true,
        type: true,
        name: true,
        language: true,
        size: true,
      },
    });

    await tx.project.update({
      where: { id: projectId },
      data: { updatedAt: new Date() },
    });

    return file;
  });
}

/**
 * Updates file content (Endpoint #20)
 */
export async function updateFileContent(fileId, projectId, content, modifiedById) {
  const size = Buffer.byteLength(content, 'utf8');

  return prisma.$transaction(async (tx) => {
    const file = await tx.fileNode.update({
      where: { id: fileId },
      data: {
        content,
        yjsState: null,
        size,
        lastModifiedById: modifiedById,
      },
      select: {
        id: true,
        size: true,
        updatedAt: true,
      },
    });

    await tx.project.update({
      where: { id: projectId },
      data: { updatedAt: new Date() },
    });

    return file;
  });
}

/**
 * Renames a node inside a locked transaction (Endpoint #21)
 */
export async function renameNode(nodeId, projectId, name) {
  const nameLower = name.toLowerCase();

  return prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, projectId);

    const current = await tx.fileNode.findFirst({
      where: { id: nodeId, projectId },
      select: { id: true, parentId: true },
    });
    if (!current) {
      throw new ApiError(404, 'NOT_FOUND', 'Node not found');
    }

    await assertUniqueSiblingName(
      tx,
      projectId,
      current.parentId,
      nameLower,
      nodeId,
      'A file or folder with this name already exists in this folder'
    );

    const node = await tx.fileNode.update({
      where: { id: nodeId },
      data: {
        name,
        nameLower,
      },
      select: {
        id: true,
        name: true,
      },
    });

    await tx.project.update({
      where: { id: projectId },
      data: { updatedAt: new Date() },
    });

    return node;
  });
}

/**
 * Moves a node to a new parent folder inside a locked transaction using recursive CTE checks (Endpoint #22)
 */
export async function moveNode(nodeId, projectId, parentId = null) {
  const targetParentId = parentId || null;

  return prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, projectId);

    const node = await tx.fileNode.findFirst({
      where: { id: nodeId, projectId },
      select: { id: true, type: true, nameLower: true },
    });
    if (!node) {
      throw new ApiError(404, 'NOT_FOUND', 'Node not found');
    }

    if (targetParentId === nodeId) {
      throw new ApiError(400, 'INVALID_MOVE', 'Cannot move node into itself');
    }

    if (targetParentId) {
      const ancestors = await resolveParentAndDepth(tx, projectId, targetParentId);

      if (node.type === 'folder' && ancestors.some((a) => a.id === nodeId)) {
        throw new ApiError(400, 'INVALID_MOVE', 'Cannot move folder into its own descendant');
      }

      if (node.type === 'folder') {
        const targetDepth = ancestors.reduce((max, row) => Math.max(max, Number(row.depth)), 0);
        const subtreeHeight = await calculateSubtreeHeight(nodeId, tx);
        if (targetDepth + subtreeHeight > LIMITS.FOLDER_NESTING_DEPTH) {
          throw new ApiError(
            409,
            'LIMIT_EXCEEDED',
            `Maximum folder nesting depth of ${LIMITS.FOLDER_NESTING_DEPTH} exceeded`
          );
        }
      }
    }

    await assertUniqueSiblingName(
      tx,
      projectId,
      targetParentId,
      node.nameLower,
      nodeId,
      'A file or folder with this name already exists in the target folder'
    );

    const moved = await tx.fileNode.update({
      where: { id: nodeId },
      data: {
        parentId: targetParentId,
      },
      select: {
        id: true,
        parentId: true,
      },
    });

    await tx.project.update({
      where: { id: projectId },
      data: { updatedAt: new Date() },
    });

    return moved;
  });
}

/**
 * Changes language of a file (Endpoint #23)
 */
export async function changeFileLanguage(fileId, projectId, language) {
  return prisma.$transaction(async (tx) => {
    const node = await tx.fileNode.update({
      where: { id: fileId },
      data: { language },
      select: {
        id: true,
        language: true,
      },
    });

    await tx.project.update({
      where: { id: projectId },
      data: { updatedAt: new Date() },
    });

    return node;
  });
}

/**
 * Recursively collects subtree IDs via CTE and deletes the node (ON DELETE CASCADE removes descendants).
 * Returns array of deleted IDs (Blueprint Section 5.7 & Endpoint #24).
 */
export async function deleteNodeWithDescendants(nodeId, projectId) {
  return prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, projectId);

    const rows = await tx.$queryRaw`
      WITH RECURSIVE tree AS (
        SELECT id, type
        FROM file_nodes
        WHERE id = ${nodeId}::uuid AND project_id = ${projectId}::uuid
        UNION ALL
        SELECT fn.id, fn.type
        FROM file_nodes fn
        INNER JOIN tree t ON fn.parent_id = t.id
      )
      SELECT id, type FROM tree
    `;

    if (!rows || rows.length === 0) {
      throw new ApiError(404, 'NOT_FOUND', 'Node not found');
    }

    await tx.fileNode.delete({
      where: { id: nodeId },
    });

    await tx.project.update({
      where: { id: projectId },
      data: { updatedAt: new Date() },
    });

    return rows.map((row) => row.id);
  });
}

/**
 * Gets breakpoints of a file (Endpoint #36) from debug_breakpoints table (with JSON fallback)
 */
export async function getFileBreakpoints(fileId, projectId) {
  const file = await prisma.fileNode.findFirst({
    where: {
      id: fileId,
      projectId,
      type: 'file',
    },
    select: {
      id: true,
      breakpoints: true,
      debugBreakpoints: {
        orderBy: { line: 'asc' },
        select: {
          line: true,
          condition: true,
          logMessage: true,
          enabled: true,
        },
      },
    },
  });

  if (!file) return null;
  if (file.debugBreakpoints && file.debugBreakpoints.length > 0) {
    return file.debugBreakpoints.map((bp) => ({
      line: bp.line,
      condition: bp.condition || null,
      logMessage: bp.logMessage || null,
      enabled: bp.enabled,
      verified: true,
    }));
  }
  return Array.isArray(file.breakpoints) ? file.breakpoints : [];
}

/**
 * Replaces breakpoints of a file (Endpoint #37) syncing both debug_breakpoints and file_nodes.breakpoints
 */
export async function updateFileBreakpoints(fileId, projectId, breakpoints, createdById = null) {
  return prisma.$transaction(async (tx) => {
    await tx.debugBreakpoint.deleteMany({
      where: { fileId, projectId },
    });

    if (breakpoints.length > 0) {
      await tx.debugBreakpoint.createMany({
        data: breakpoints.map((bp) => ({
          projectId,
          fileId,
          line: bp.line,
          condition: bp.condition || null,
          logMessage: bp.logMessage || null,
          enabled: bp.enabled !== false,
          createdById,
        })),
      });
    }

    return tx.fileNode.update({
      where: { id: fileId },
      data: {
        breakpoints,
      },
      select: {
        id: true,
        breakpoints: true,
      },
    });
  });
}
