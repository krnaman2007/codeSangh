import prisma from '../db/prisma.js';

function serializeMessage(msg) {
  return {
    id: msg.id,
    conversationId: msg.conversationId,
    role: msg.role,
    content: msg.content,
    context: msg.context || null,
    model: msg.model || null,
    inputTokens: msg.inputTokens ?? null,
    outputTokens: msg.outputTokens ?? null,
    createdAt: msg.createdAt instanceof Date ? msg.createdAt.toISOString() : msg.createdAt,
  };
}

function serializeConversation(conv, includeMessages = false) {
  const base = {
    id: conv.id,
    projectId: conv.projectId,
    userId: conv.userId,
    title: conv.title,
    createdAt: conv.createdAt instanceof Date ? conv.createdAt.toISOString() : conv.createdAt,
    updatedAt: conv.updatedAt instanceof Date ? conv.updatedAt.toISOString() : conv.updatedAt,
  };
  if (includeMessages) {
    base.messages = (conv.messages || []).map(serializeMessage);
  }
  return base;
}

/**
 * Lists user's AI conversations for a project ordered newest first (Endpoint #64)
 */
export async function listAiConversations({ projectId, userId, page = 1, limit = 20 }) {
  const p = Math.max(1, parseInt(page, 10) || 1);
  const l = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
  const skip = (p - 1) * l;

  const [total, rows] = await Promise.all([
    prisma.aiConversation.count({ where: { projectId, userId } }),
    prisma.aiConversation.findMany({
      where: { projectId, userId },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
      skip,
      take: l,
      select: {
        id: true,
        projectId: true,
        userId: true,
        title: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
  ]);

  return {
    items: rows.map((r) => ({
      id: r.id,
      title: r.title,
      updatedAt: r.updatedAt.toISOString(),
    })),
    page: p,
    limit: l,
    total,
  };
}

/**
 * Retrieves a conversation and its chronological messages scoped to (projectId, userId)
 */
export async function findAiConversationWithMessages({ projectId, userId, conversationId }) {
  const conv = await prisma.aiConversation.findFirst({
    where: { id: conversationId, projectId, userId },
    include: {
      messages: {
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  return conv ? serializeConversation(conv, true) : null;
}

/**
 * Creates a new AI conversation for (projectId, userId)
 */
export async function createAiConversation({ id, projectId, userId, title }) {
  const conv = await prisma.aiConversation.create({
    data: {
      ...(id ? { id } : {}),
      projectId,
      userId,
      title: title ? String(title).slice(0, 120) : null,
    },
  });

  return serializeConversation({ ...conv, messages: [] }, true);
}

/**
 * Appends messages to an existing AI conversation inside a transaction
 */
export async function appendAiMessages({ conversationId, messages }) {
  const createdMessages = await prisma.$transaction(async (tx) => {
    const inserted = [];
    for (const msg of messages) {
      const row = await tx.aiMessage.create({
        data: {
          ...(msg.id ? { id: msg.id } : {}),
          conversationId,
          role: msg.role,
          content: msg.content,
          context: msg.context ?? undefined,
          model: msg.model || null,
          inputTokens: msg.inputTokens ?? null,
          outputTokens: msg.outputTokens ?? null,
          ...(msg.createdAt ? { createdAt: new Date(msg.createdAt) } : {}),
        },
      });
      inserted.push(serializeMessage(row));
    }

    await tx.aiConversation.update({
      where: { id: conversationId },
      data: { updatedAt: new Date() },
    });

    return inserted;
  });

  return createdMessages;
}

/**
 * Deletes an AI conversation (messages cascade via FK ON DELETE CASCADE)
 */
export async function deleteAiConversation({ projectId, userId, conversationId }) {
  const res = await prisma.aiConversation.deleteMany({
    where: { id: conversationId, projectId, userId },
  });
  return res.count > 0;
}
