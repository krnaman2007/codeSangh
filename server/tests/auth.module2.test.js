import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import request from 'supertest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');

function extractRefreshCookie(res) {
  const cookies = res.headers['set-cookie'] || [];
  const row = cookies.find((c) => c.startsWith('refreshToken='));
  if (!row) return null;
  return row.split(';')[0];
}

test('Module 2: Auth Security, Refresh Concurrency, Expired Logout, Preferences & Cleanup', async (t) => {
  const pgUser = process.env.PGUSER || process.env.USER || 'om_upadhyay';
  const testDbName = `codesangh_mod2_${process.pid}_${Date.now()}`;
  const testDbUrl = `postgresql://${pgUser}@localhost:5432/${testDbName}?sslmode=disable`;

  process.env.DATABASE_URL = testDbUrl;
  process.env.DIRECT_URL = testDbUrl;
  process.env.GIT_CRED_KEY = crypto.randomBytes(32).toString('base64');
  process.env.BCRYPT_ROUNDS = '4'; // Fast hashing strictly in test process

  execFileSync('createdb', ['-h', 'localhost', testDbName], { stdio: 'pipe' });
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, DATABASE_URL: testDbUrl, DIRECT_URL: testDbUrl },
    stdio: 'pipe',
  });

  const { default: prisma } = await import('../src/db/prisma.js');
  const { default: app } = await import('../src/app.js');
  const { default: env } = await import('../src/config/env.js');
  const { resetRateLimiters } = await import('../src/middleware/rateLimiter.js');
  const { hashToken } = await import('../src/services/token.service.js');
  const { startSessionCleanupJob } = await import('../src/jobs/sessionCleanup.js');

  let cleanupDone = false;
  t.after(async () => {
    if (cleanupDone) return;
    cleanupDone = true;
    await prisma.$disconnect();
    execFileSync('dropdb', ['-h', 'localhost', '--if-exists', testDbName], { stdio: 'pipe' });
  });

  t.afterEach(async () => {
    await resetRateLimiters();
  });

  const dbCheck = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert.equal(dbCheck[0].name, testDbName);

  await t.test('1. Persisted preferences load consistently after register, login, refresh, update, and /me', async () => {
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        name: 'Alice Owner',
        email: 'Alice.Owner@DevSync.dev',
        password: 'Password123',
      });

    assert.equal(regRes.status, 201);
    assert.deepEqual(regRes.body.data.user.preferences, {
      aiSuggestions: true,
      suggestionDelayMs: 400,
    });
    const token1 = regRes.body.data.accessToken;
    const cookie1 = extractRefreshCookie(regRes);
    assert.ok(cookie1);

    // Update name, avatarColor, and suggestionDelayMs via PATCH /users/me
    const patchRes = await request(app)
      .patch('/api/v1/users/me')
      .set('Authorization', `Bearer ${token1}`)
      .send({
        name: 'Alice Updated',
        avatarColor: '#EC4899',
        preferences: { aiSuggestions: false, suggestionDelayMs: 1150 },
      });

    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.data.user.name, 'Alice Updated');
    assert.equal(patchRes.body.data.user.avatarColor, '#EC4899');
    assert.deepEqual(patchRes.body.data.user.preferences, {
      aiSuggestions: false,
      suggestionDelayMs: 1150,
    });

    // POST /auth/refresh must immediately return the persisted preferences
    const refreshRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie1);

    assert.equal(refreshRes.status, 200);
    assert.equal(refreshRes.body.data.user.name, 'Alice Updated');
    assert.equal(refreshRes.body.data.user.avatarColor, '#EC4899');
    assert.deepEqual(refreshRes.body.data.user.preferences, {
      aiSuggestions: false,
      suggestionDelayMs: 1150,
    });

    // POST /auth/login must also include persisted preferences cleanly
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice.owner@devsync.dev', password: 'Password123' });

    assert.equal(loginRes.status, 200);
    assert.deepEqual(loginRes.body.data.user.preferences, {
      aiSuggestions: false,
      suggestionDelayMs: 1150,
    });

    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${loginRes.body.data.accessToken}`);
    assert.equal(meRes.status, 200);
    assert.deepEqual(meRes.body.data.user.preferences, {
      aiSuggestions: false,
      suggestionDelayMs: 1150,
    });
  });

  await t.test('2. Refresh token reuse triggers theft detection & revokes all user sessions', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice.owner@devsync.dev', password: 'Password123' });
    const cookie1 = extractRefreshCookie(loginRes);

    // Rotate once legitimately
    const refreshRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie1);
    assert.equal(refreshRes.status, 200);
    const cookie2 = extractRefreshCookie(refreshRes);
    assert.ok(cookie2 && cookie2 !== cookie1);

    // Attacker replays old revoked cookie1 -> 401 and all user sessions revoked
    const reuseRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie1);
    assert.equal(reuseRes.status, 401);
    assert.equal(reuseRes.body.error.code, 'AUTH_REQUIRED');

    // Legitimate rotated cookie2 is now also revoked by theft detection
    const afterTheftRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie2);
    assert.equal(afterTheftRes.status, 401);
    assert.equal(afterTheftRes.body.error.code, 'AUTH_REQUIRED');
  });

  await t.test('3. Simultaneous refresh requests with same cookie are serialized atomically (1 wins, rest fail)', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice.owner@devsync.dev', password: 'Password123' });
    const sharedCookie = extractRefreshCookie(loginRes);

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        request(app).post('/api/v1/auth/refresh').set('Cookie', sharedCookie)
      )
    );

    const statuses = responses.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 200).length, 1);
    assert.equal(statuses.filter((s) => s === 401).length, 5);
    assert.equal(statuses.filter((s) => s >= 500).length, 0);
  });

  await t.test('4. Expired access token on logout still revokes server refresh session', async () => {
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice.owner@devsync.dev', password: 'Password123' });

    const userId = loginRes.body.data.user.id;
    const cookie = extractRefreshCookie(loginRes);
    const rawRefresh = decodeURIComponent(cookie.replace('refreshToken=', ''));
    const sessionHash = hashToken(rawRefresh);

    // Forge an already-expired JWT access token for that user
    const expiredJwt = jwt.sign(
      { sub: userId, name: 'Alice Updated' },
      env.JWT_ACCESS_SECRET,
      { expiresIn: -60 }
    );

    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${expiredJwt}`)
      .set('Cookie', cookie);

    assert.equal(logoutRes.status, 204);
    const clearedSetCookie = (logoutRes.headers['set-cookie'] || []).join(';');
    assert.match(clearedSetCookie, /refreshToken=;/);

    const sessionRow = await prisma.session.findUnique({ where: { tokenHash: sessionHash } });
    assert.ok(sessionRow.revokedAt instanceof Date);

    // Subsequent refresh using the logged-out cookie must be rejected
    const refreshAfterLogout = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', cookie);
    assert.equal(refreshAfterLogout.status, 401);
  });

  await t.test('5. Rate limiters throttle login (10/15m), register (10/15m), and search (30/min)', async () => {
    await resetRateLimiters();

    // Login throttling: 10 allowed, 11th returns 429 RATE_LIMITED
    for (let i = 0; i < 10; i++) {
      const r = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'alice.owner@devsync.dev', password: 'WrongPassword1' });
      assert.equal(r.status, 401);
    }
    const blockedLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice.owner@devsync.dev', password: 'Password123' });
    assert.equal(blockedLogin.status, 429);
    assert.equal(blockedLogin.body.error.code, 'RATE_LIMITED');

    await resetRateLimiters();

    // Register throttling: 10 allowed (409 on existing email still counts), 11th returns 429 RATE_LIMITED
    for (let i = 0; i < 10; i++) {
      const r = await request(app)
        .post('/api/v1/auth/register')
        .send({ name: 'Spam Test', email: 'alice.owner@devsync.dev', password: 'Password123' });
      assert.equal(r.status, 409);
    }
    const blockedReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Spam Blocked', email: 'newuser@devsync.dev', password: 'Password123' });
    assert.equal(blockedReg.status, 429);
    assert.equal(blockedReg.body.error.code, 'RATE_LIMITED');

    await resetRateLimiters();

    // Setup owner project + editor + viewer + search target user
    const ownerLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice.owner@devsync.dev', password: 'Password123' });
    const ownerToken = ownerLogin.body.data.accessToken;

    const projRes = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Module 2 Access Project' });
    const projectId = projRes.body.data.project.id;

    // 30 allowed search requests, 31st returns 429 RATE_LIMITED
    for (let i = 0; i < 30; i++) {
      const s = await request(app)
        .get('/api/v1/users/search')
        .query({ q: 'nonexistent', projectId })
        .set('Authorization', `Bearer ${ownerToken}`);
      assert.equal(s.status, 200);
    }
    const blockedSearch = await request(app)
      .get('/api/v1/users/search')
      .query({ q: 'nonexistent', projectId })
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(blockedSearch.status, 429);
    assert.equal(blockedSearch.body.error.code, 'RATE_LIMITED');
  });

  await t.test('6. Owner/Editor/Viewer account flows, password change revocation, and invite search isolation', async () => {
    await resetRateLimiters();

    const ownerLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice.owner@devsync.dev', password: 'Password123' });
    const ownerToken = ownerLogin.body.data.accessToken;
    const ownerCookie = extractRefreshCookie(ownerLogin);

    const editorReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Bob Editor', email: 'bob.editor@devsync.dev', password: 'Password123' });
    const editorToken = editorReg.body.data.accessToken;
    const editorUser = editorReg.body.data.user;

    const viewerReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Cara Viewer', email: 'cara.viewer@devsync.dev', password: 'Password123' });
    const viewerToken = viewerReg.body.data.accessToken;
    const viewerUser = viewerReg.body.data.user;

    const candidateReg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Dave Candidate', email: 'dave.cand@devsync.dev', password: 'Password123' });
    assert.equal(candidateReg.status, 201);

    const projRes = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ name: 'Role Check Project' });
    const projectId = projRes.body.data.project.id;

    await request(app)
      .post(`/api/v1/projects/${projectId}/collaborators`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: editorUser.email, role: 'editor' })
      .expect(201);

    await request(app)
      .post(`/api/v1/projects/${projectId}/collaborators`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ email: viewerUser.email, role: 'viewer' })
      .expect(201);

    // Owner searches prefix -> excludes owner & current collaborators, finds Dave
    const searchOwner = await request(app)
      .get('/api/v1/users/search')
      .query({ q: 'dav', projectId })
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(searchOwner.status, 200);
    assert.equal(searchOwner.body.data.users.length, 1);
    assert.equal(searchOwner.body.data.users[0].email, 'dave.cand@devsync.dev');

    // Editor and Viewer cannot use /users/search (403 FORBIDDEN); non-member gets 404
    const searchEditor = await request(app)
      .get('/api/v1/users/search')
      .query({ q: 'dav', projectId })
      .set('Authorization', `Bearer ${editorToken}`);
    assert.equal(searchEditor.status, 403);

    const searchViewer = await request(app)
      .get('/api/v1/users/search')
      .query({ q: 'dav', projectId })
      .set('Authorization', `Bearer ${viewerToken}`);
    assert.equal(searchViewer.status, 403);

    const searchNonMember = await request(app)
      .get('/api/v1/users/search')
      .query({ q: 'dav', projectId })
      .set('Authorization', `Bearer ${candidateReg.body.data.accessToken}`);
    assert.equal(searchNonMember.status, 404);

    // Viewer & Editor CAN manage their own profile, preferences, and password
    const viewerPatch = await request(app)
      .patch('/api/v1/users/me')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ name: 'Cara Updated', avatarColor: '#10B981', preferences: { suggestionDelayMs: 900 } });
    assert.equal(viewerPatch.status, 200);
    assert.equal(viewerPatch.body.data.user.preferences.suggestionDelayMs, 900);

    // Second login creates an extra device session for Owner
    const secondOwnerLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'alice.owner@devsync.dev', password: 'Password123' });
    const otherDeviceCookie = extractRefreshCookie(secondOwnerLogin);

    // Wrong currentPassword rejected with 401
    const badPw = await request(app)
      .patch('/api/v1/users/me/password')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Cookie', ownerCookie)
      .send({ currentPassword: 'WrongPassword1', newPassword: 'NewPassword999' });
    assert.equal(badPw.status, 401);

    // Valid password change revokes other device session while preserving current device session
    const okPw = await request(app)
      .patch('/api/v1/users/me/password')
      .set('Authorization', `Bearer ${ownerToken}`)
      .set('Cookie', ownerCookie)
      .send({ currentPassword: 'Password123', newPassword: 'NewPassword999' });
    assert.equal(okPw.status, 204);

    // Other device session was revoked in DB immediately on password change
    const otherHash = hashToken(decodeURIComponent(otherDeviceCookie.replace('refreshToken=', '')));
    const otherSessionRow = await prisma.session.findUnique({ where: { tokenHash: otherHash } });
    assert.ok(otherSessionRow.revokedAt instanceof Date);

    // Current device cookie still refreshes cleanly BEFORE any revoked-token replay occurs
    const currentStillValid = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', ownerCookie);
    assert.equal(currentStillValid.status, 200);

    // Attempting to use the revoked other-device cookie is rejected with 401
    const revokedOtherRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', otherDeviceCookie);
    assert.equal(revokedOtherRefresh.status, 401);
  });

  await t.test('7. Scheduled session cleanup removes expired rows while keeping valid sessions', async () => {
    const user = await prisma.user.findUnique({ where: { email: 'cara.viewer@devsync.dev' } });
    const expiredHash = hashToken(`expired-${Date.now()}`);
    const activeHash = hashToken(`active-${Date.now()}`);

    await prisma.session.createMany({
      data: [
        {
          userId: user.id,
          tokenHash: expiredHash,
          expiresAt: new Date(Date.now() - 60 * 60 * 1000),
        },
        {
          userId: user.id,
          tokenHash: activeHash,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      ],
    });

    const job = startSessionCleanupJob({ cronExpression: '0 * * * *' });
    try {
      const res = await job.runNow();
      assert.ok(res.count >= 1);

      const expiredFound = await prisma.session.findUnique({ where: { tokenHash: expiredHash } });
      const activeFound = await prisma.session.findUnique({ where: { tokenHash: activeHash } });
      assert.equal(expiredFound, null);
      assert.ok(activeFound);
    } finally {
      job.stop();
    }
  });
});
