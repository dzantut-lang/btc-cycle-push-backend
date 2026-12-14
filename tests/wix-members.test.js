'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getWixAdminToken,
  createOrApproveMember,
  provisionPaidMember,
  clearTokenCache
} = require('../wix-members');

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

test('Wix admin token uses the Headless client_credentials flow and caches the token', async () => {
  clearTokenCache();
  let calls = 0;
  const fetchMock = async (url, options) => {
    calls++;
    assert.equal(url, 'https://www.wixapis.com/oauth2/token');
    assert.deepEqual(JSON.parse(options.body), {
      grant_type: 'client_credentials',
      client_id: 'client-id',
      client_secret: 'client-secret'
    });
    return response(200, { access_token: 'wix-token', expires_in: 14400 });
  };
  const env = { WIX_CLIENT_ID: 'client-id', WIX_CLIENT_SECRET: 'client-secret' };
  assert.equal(await getWixAdminToken(env, fetchMock), 'wix-token');
  assert.equal(await getWixAdminToken(env, fetchMock), 'wix-token');
  assert.equal(calls, 1);
  clearTokenCache();
});

test('paid subscriber is found or created, approved, and receives one password setup email', async () => {
  clearTokenCache();
  const calls = [];
  const fetchMock = async (url, options) => {
    calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith('/oauth2/token')) return response(200, { access_token: 'wix-token', expires_in: 14400 });
    if (url.endsWith('/members/v1/members/query')) return response(200, { members: [] });
    if (url.endsWith('/members/v1/members')) {
      return response(200, { member: { id: 'member-1', loginEmail: 'buyer@example.com', status: 'PENDING' } });
    }
    if (url.endsWith('/members/v1/members/member-1/approve')) {
      return response(200, { member: { id: 'member-1', loginEmail: 'buyer@example.com', status: 'APPROVED' } });
    }
    if (url.endsWith('/identity/members/v1/auth/members/send-set-password-email')) {
      return response(200, { accepted: true });
    }
    throw new Error('Unexpected Wix URL: ' + url);
  };
  const order = { email: 'buyer@example.com', displayName: 'Buyer Example', status: 'PAID_AWAITING_REGISTRATION' };
  const result = await provisionPaidMember(order, {
    env: { WIX_CLIENT_ID: 'client-id', WIX_CLIENT_SECRET: 'client-secret' },
    fetchImpl: fetchMock
  });
  assert.equal(result.memberId, 'member-1');
  assert.equal(result.provisioningStatus, 'ACTIVE');
  assert.ok(result.passwordEmailSentAt);
  assert.equal(calls.filter(call => call.url.endsWith('/members/v1/members')).length, 1);
  assert.equal(calls.filter(call => call.url.endsWith('/members/v1/members/member-1/approve')).length, 1);
  assert.equal(calls.filter(call => call.url.endsWith('/identity/members/v1/auth/members/send-set-password-email')).length, 1);
  clearTokenCache();
});
