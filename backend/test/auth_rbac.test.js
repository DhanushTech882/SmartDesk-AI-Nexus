const test = require('node:test');
const assert = require('node:assert/strict');
const { requireAuth, requireRole, canAccessTicket, canModifyTicket } = require('../middleware/auth');
const { createApp } = require('../server');

test('Auth & RBAC Security — Anti-Spoofing & Ownership', async (t) => {
  await t.test('rejects spoofed x-user-role: admin header with 401 when no valid session cookie/token exists', async () => {
    const req = {
      cookies: {},
      headers: {
        'x-user-role': 'admin',
        'x-user-id': '00000000-0000-0000-0000-000000000000',
        authorization: 'Bearer admin'
      }
    };
    let capturedErr = null;
    await requireAuth(req, {}, (err) => { capturedErr = err; });
    assert.ok(capturedErr);
    assert.equal(capturedErr.statusCode, 401);
  });

  await t.test('requireRole rejects employee on admin/agent route with 403', () => {
    const middleware = requireRole('agent', 'admin');
    let err = null;
    middleware({ user: { id: 'u1', role: 'employee' } }, {}, (e) => { err = e; });
    assert.ok(err);
    assert.equal(err.statusCode, 403);
  });

  await t.test('employee can only access own tickets and cannot modify ticket fields', () => {
    const emp = { id: 'emp-1', role: 'employee' };
    const ownTicket = { requester_id: 'emp-1' };
    const otherTicket = { requester_id: 'emp-2' };
    assert.equal(canAccessTicket(emp, ownTicket), true);
    assert.equal(canAccessTicket(emp, otherTicket), false);
    assert.equal(canModifyTicket(emp, ownTicket), false);

    const agent = { id: 'agt-1', role: 'agent' };
    assert.equal(canAccessTicket(agent, otherTicket), true);
    assert.equal(canModifyTicket(agent, otherTicket), true);
  });

  await t.test('protected HTTP endpoint rejects unauthenticated & spoofed requests with 401', async () => {
    const app = createApp();
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${baseUrl}/api/tickets`, {
        headers: { 'x-user-role': 'admin' }
      });
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.success, false);
      assert.equal(body.error.code, 'UNAUTHORIZED');
      assert.ok(body.requestId);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
