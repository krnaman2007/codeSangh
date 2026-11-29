import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { io as ioClient } from 'socket.io-client';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');

function onceEvent(socket, event, predicate = () => true, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    function handler(payload) {
      if (predicate(payload)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(payload);
      }
    }
    socket.on(event, handler);
  });
}

test('Module 11: Gemini SSE Streaming, Partial Persistence, Privacy, Throttling, Timeout, AI_DISABLED & Inline Completion RBAC', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod11_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;

  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');
  process.env.BCRYPT_ROUNDS = '4';
  process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'mod11-test-access-secret-1234';
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'mod11-test-refresh-secret-1234';
  process.env.GEMINI_API_KEY = 'test-gemini-key-mod11';
  process.env.AI_CHAT_RATE_LIMIT = '10';
  process.env.AI_CHAT_TIMEOUT_MS = '3000';

  execFileSync('createdb', [testDbName]);
  execFileSync('npx', ['prisma', 'db', 'push', '--force-reset', '--accept-data-loss'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
    stdio: 'pipe',
  });

  const { default: app } = await import('../src/app.js');
  const { initSocketServer } = await import('../src/sockets/index.js');
  const { setAiClientFactory, completionCache } = await import('../src/services/ai.service.js');
  const { resetRateLimiters } = await import('../src/middleware/rateLimiter.js');
  const { default: prisma } = await import('../src/db/prisma.js');

  let aiScenario = 'normal';
  let capturedPrompts = [];
  setAiClientFactory(() => ({
    models: {
      generateContentStream: async ({ contents, config }) => {
        capturedPrompts.push(contents);
        async function* gen() {
          if (aiScenario === 'normal') {
            yield { text: 'Hello ', usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 5 } };
            yield { text: 'world!', usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 14 } };
          } else if (aiScenario === 'mid-error') {
            yield { text: 'Partial before crash', usageMetadata: { promptTokenCount: 90, candidatesTokenCount: 4 } };
            throw new Error('Upstream Gemini 503');
          } else if (aiScenario === 'slow') {
            yield { text: 'Starting slow...', usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 3 } };
            await new Promise((resolve) => {
              const id = setTimeout(resolve, 1500);
              config?.abortSignal?.addEventListener('abort', () => {
                clearTimeout(id);
                resolve();
              });
            });
          }
        }
        return gen();
      },
      generateContent: async () => ({
        text: 'return a + b;',
      }),
    },
  }));

  const httpServer = http.createServer(app);
  initSocketServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.disconnect();
    setAiClientFactory(null);
    completionCache.clear();
    await resetRateLimiters();
    if (global.io) await new Promise((r) => global.io.close(r));
    else await new Promise((r) => httpServer.close(r));
    await prisma.$disconnect();
    execFileSync('dropdb', ['--if-exists', testDbName]);
  });

  async function registerUser(email, name) {
    const res = await request(httpServer).post('/api/v1/auth/register').send({
      email,
      name,
      password: 'Password123!',
    });
    assert.equal(res.status, 201);
    return res.body.data;
  }

  const owner = await registerUser('owner-ai11@devsync.io', 'Owner AI');
  const editor = await registerUser('editor-ai11@devsync.io', 'Editor AI');
  const viewer = await registerUser('viewer-ai11@devsync.io', 'Viewer AI');

  const projRes = await request(httpServer)
    .post('/api/v1/projects')
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ name: 'Mod11 AI Workspace' });
  const projectId = projRes.body.data.project.id;

  await request(httpServer)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ email: editor.user.email, role: 'editor' });
  await request(httpServer)
    .post(`/api/v1/projects/${projectId}/collaborators`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ email: viewer.user.email, role: 'viewer' });

  // Create large file (>65 KB) to verify bounded context truncation
  const fileRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/files`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ name: 'large.js', language: 'javascript' });
  const fileId = fileRes.body.data.node.id;
  await request(httpServer)
    .put(`/api/v1/projects/${projectId}/files/${fileId}/content`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ content: 'const line = 1;\n' + 'x'.repeat(70 * 1024) });

  // 1. Streaming SSE succeeds with provider disclosure + actual usageMetadata tokens
  aiScenario = 'normal';
  const sseRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/chat`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({
      message: 'Explain this file',
      mode: 'explain',
      context: { fileId, selection: { startLine: 1, endLine: 1 } },
    });
  assert.equal(sseRes.status, 200);
  assert.ok(sseRes.text.includes('event: meta'));
  assert.ok(sseRes.text.includes('"provider":"gemini"'));
  assert.ok(sseRes.text.includes('"text":"Hello "'));
  assert.ok(sseRes.text.includes('"inputTokens":120'));
  assert.ok(sseRes.text.includes('"outputTokens":14'));
  assert.ok(capturedPrompts[0].includes('...[truncated]'));

  // Extract conversationId & verify privacy isolation
  const convMatch = sseRes.text.match(/"conversationId":"([^"]+)"/);
  assert.ok(convMatch);
  const convId = convMatch[1];

  const viewerReadOtherConv = await request(httpServer)
    .get(`/api/v1/projects/${projectId}/ai/conversations/${convId}`)
    .set('Authorization', `Bearer ${viewer.accessToken}`);
  assert.equal(viewerReadOtherConv.status, 404);

  const editorReadOwnConv = await request(httpServer)
    .get(`/api/v1/projects/${projectId}/ai/conversations/${convId}`)
    .set('Authorization', `Bearer ${editor.accessToken}`);
  assert.equal(editorReadOwnConv.status, 200);
  assert.equal(editorReadOwnConv.body.data.conversation.messages.length, 2);

  // 2. Streaming failure mid-stream saves durable partial assistant message!
  aiScenario = 'mid-error';
  const failRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/chat`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ conversationId: convId, message: 'Trigger mid failure', mode: 'fix' });
  assert.equal(failRes.status, 200);
  assert.ok(failRes.text.includes('event: error'));
  assert.ok(failRes.text.includes('"partialSaved":true'));

  const afterErrConv = await request(httpServer)
    .get(`/api/v1/projects/${projectId}/ai/conversations/${convId}`)
    .set('Authorization', `Bearer ${editor.accessToken}`);
  const lastMsg = afterErrConv.body.data.conversation.messages.at(-1);
  assert.equal(lastMsg.role, 'assistant');
  assert.equal(lastMsg.content, 'Partial before crash');
  assert.equal(lastMsg.context.incomplete, true);

  // 3. Provider timeout triggers clean error and saves partial output
  aiScenario = 'slow';
  process.env.AI_CHAT_TIMEOUT_MS = '80';
  const timeoutRes = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/chat`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ message: 'Slow question', mode: 'ask' });
  assert.equal(timeoutRes.status, 200);
  assert.ok(timeoutRes.text.includes('timed out'));
  process.env.AI_CHAT_TIMEOUT_MS = '3000';

  // 4. Viewer restrictions: Viewer can chat, CANNOT request inline code completions (403)
  aiScenario = 'normal';
  const viewerChat = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/chat`)
    .set('Authorization', `Bearer ${viewer.accessToken}`)
    .send({ message: 'Viewer ask question', mode: 'ask' });
  assert.equal(viewerChat.status, 200);

  const viewerComplete = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/complete`)
    .set('Authorization', `Bearer ${viewer.accessToken}`)
    .send({ fileId, language: 'javascript', prefix: 'function f() {', suffix: '}', cursor: { line: 1, column: 1 } });
  assert.equal(viewerComplete.status, 403);

  const editorComplete = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/complete`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ fileId, language: 'javascript', prefix: 'function f() {', suffix: '}', cursor: { line: 1, column: 1 } });
  assert.equal(editorComplete.status, 200);
  assert.equal(editorComplete.body.data.suggestion.text, 'return a + b;');
  assert.equal(editorComplete.body.data.provider, 'gemini');

  // 5. Owner AI settings live enforcement + socket broadcast
  const editorSettingsAttempt = await request(httpServer)
    .patch(`/api/v1/projects/${projectId}/settings`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ aiEnabled: false });
  assert.equal(editorSettingsAttempt.status, 403);

  const viewerSock = ioClient(baseUrl, {
    auth: { token: viewer.accessToken },
    transports: ['websocket'],
  });
  sockets.push(viewerSock);
  await onceEvent(viewerSock, 'connect');
  viewerSock.emit('project:join', { projectId });
  await new Promise((r) => setTimeout(r, 100));

  const settingsChangedPromise = onceEvent(viewerSock, 'settings:changed');
  const disableRes = await request(httpServer)
    .patch(`/api/v1/projects/${projectId}/settings`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ aiEnabled: false });
  assert.equal(disableRes.status, 200);
  const settingsEvent = await settingsChangedPromise;
  assert.equal(settingsEvent.settings.aiEnabled, false);

  const disabledChat = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/chat`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ message: 'Should be blocked', mode: 'ask' });
  assert.equal(disabledChat.status, 403);
  assert.equal(disabledChat.body.error.code, 'AI_DISABLED');

  const disabledComplete = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/complete`)
    .set('Authorization', `Bearer ${editor.accessToken}`)
    .send({ fileId, language: 'javascript', prefix: 'const a = ', suffix: '', cursor: { line: 1, column: 1 } });
  assert.equal(disabledComplete.status, 403);
  assert.equal(disabledComplete.body.error.code, 'AI_DISABLED');

  // 6. Chat rate limiting returns 429 RATE_LIMITED
  await request(httpServer)
    .patch(`/api/v1/projects/${projectId}/settings`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ aiEnabled: true });
  await resetRateLimiters();
  process.env.AI_CHAT_RATE_LIMIT = '2';

  const r1 = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/chat`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ message: 'msg 1', mode: 'ask' });
  const r2 = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/chat`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ message: 'msg 2', mode: 'ask' });
  const r3 = await request(httpServer)
    .post(`/api/v1/projects/${projectId}/ai/chat`)
    .set('Authorization', `Bearer ${owner.accessToken}`)
    .send({ message: 'msg 3', mode: 'ask' });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 429);
  assert.equal(r3.body.error.code, 'RATE_LIMITED');
});
