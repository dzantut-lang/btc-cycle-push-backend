'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  getWixAdminToken,
  createOrApproveMember,
  provisionPaidMember,
  sendAppAccessEmail,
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

test('paid subscriber is found or created, approved, and receives one direct app-access email', async () => {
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
    if (url.endsWith('/emails/transmissions/v1/email-transmissions/send')) {
      assert.equal(options.headers['wix-site-id'], 'site-id');
      const body = JSON.parse(options.body);
      assert.equal(body.emailTransmission.toRecipients[0].emailAddress, 'buyer@example.com');
      assert.equal(body.emailTransmission.type, 'TRANSACTIONAL');
      assert.ok(body.emailTransmission.emailHtmlContent.includes('https://app.example.com'));
      assert.equal(body.idempotencyKey, '123e4567-e89b-42d3-a456-426614174000');
      return response(200, { emailTransmission: { id: 'email-1', status: 'ACCEPTED' } });
    }
    throw new Error('Unexpected Wix URL: ' + url);
  };
  const order = { orderId: '123e4567-e89b-42d3-a456-426614174000', email: 'buyer@example.com', displayName: 'Buyer Example', status: 'PAID_AWAITING_REGISTRATION' };
  const result = await provisionPaidMember(order, {
    env: { WIX_CLIENT_ID: 'client-id', WIX_CLIENT_SECRET: 'client-secret', WIX_SITE_ID: 'site-id', BTC_CYCLE_APP_URL: 'https://app.example.com' },
    fetchImpl: fetchMock
  });
  assert.equal(result.memberId, 'member-1');
  assert.equal(result.provisioningStatus, 'ACTIVE');
  assert.ok(result.appAccessEmailSentAt);
  assert.equal(result.appAccessEmailTransmissionId, 'email-1');
  assert.equal(calls.filter(call => call.url.endsWith('/members/v1/members')).length, 1);
  assert.equal(calls.filter(call => call.url.endsWith('/members/v1/members/member-1/approve')).length, 1);
  assert.equal(calls.filter(call => call.url.endsWith('/emails/transmissions/v1/email-transmissions/send')).length, 1);
  assert.equal(calls.filter(call => call.url.endsWith('/members/v1/auth/members/send-set-password-email')).length, 0);
  clearTokenCache();
});


test('first-access email uses the Wix Headless Recovery API with the app redirect and OAuth client', async () => {
  clearTokenCache();
  const calls = [];
  const fetchMock = async (url, options) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith('/oauth2/token')) return response(200, { access_token: 'wix-token', expires_in: 14400 });
    if (url.endsWith('/_api/iam/recovery/v1/send-email')) {
      assert.deepEqual(calls.at(-1).body, {
        email: 'buyer@example.com',
        language: 'pt',
        redirect: {
          url: 'https://app.example.com/',
          clientId: 'headless-client-id'
        }
      });
      return response(200, {});
    }
    throw new Error('Unexpected Wix URL: ' + url);
  };
  const { sendSetPasswordEmail } = require('../wix-members');
  const result = await sendSetPasswordEmail(' Buyer@Example.com ', {
    env: {
      WIX_CLIENT_ID: 'headless-client-id',
      WIX_CLIENT_SECRET: 'client-secret',
      BTC_CYCLE_APP_URL: 'https://app.example.com/'
    },
    fetchImpl: fetchMock
  });
  assert.deepEqual(result, {});
  assert.ok(calls.some(call => call.url.endsWith('/_api/iam/recovery/v1/send-email')));
  clearTokenCache();
});

test('welcome-email failure does not block member provisioning or trial access', async () => {
  clearTokenCache();
  const fetchMock = async (url, options) => {
    if (url.endsWith('/oauth2/token')) return response(200, { access_token: 'wix-token', expires_in: 14400 });
    if (url.endsWith('/members/v1/members/query')) return response(200, {
      members: [{ id: 'member-existing', loginEmail: 'buyer@example.com', status: 'APPROVED' }]
    });
    if (url.endsWith('/emails/transmissions/v1/email-transmissions/send')) {
      return response(500, { message: 'email service unavailable' });
    }
    throw new Error('Unexpected Wix URL: ' + url);
  };
  const order = {
    orderId: '123e4567-e89b-42d3-a456-426614174000',
    email: 'buyer@example.com',
    displayName: 'Buyer Example',
    status: 'PENDING_PAYMENT'
  };
  const result = await provisionPaidMember(order, {
    env: {
      WIX_CLIENT_ID: 'client-id',
      WIX_CLIENT_SECRET: 'client-secret',
      WIX_SITE_ID: 'site-id',
      BTC_CYCLE_APP_URL: 'https://app.example.com'
    },
    fetchImpl: fetchMock
  });
  assert.equal(result.memberId, 'member-existing');
  assert.equal(result.provisioningStatus, 'ACTIVE');
  assert.equal(result.appAccessEmailStatus, 'FAILED');
  assert.equal(result.appAccessEmailSentAt, undefined);
  assert.equal(result.appAccessEmailError, 'WIX_API_HTTP_500');
  clearTokenCache();
});
