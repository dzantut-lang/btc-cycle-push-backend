'use strict';

let cachedToken = null;
let tokenExpiresAt = 0;

function isWixAdminConfigured(env = process.env) {
  return Boolean(env.WIX_CLIENT_ID && env.WIX_CLIENT_SECRET);
}

async function getWixAdminToken(env = process.env, fetchImpl = fetch) {
  if (!isWixAdminConfigured(env)) throw new Error('WIX_ADMIN_CREDENTIALS_MISSING');
  if (cachedToken && Date.now() < tokenExpiresAt - 60000) return cachedToken;

  const response = await fetchImpl('https://www.wixapis.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials',
      client_id: env.WIX_CLIENT_ID,
      client_secret: env.WIX_CLIENT_SECRET
    }),
    signal: AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    const error = new Error('WIX_TOKEN_HTTP_' + response.status);
    error.details = data;
    throw error;
  }
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + Number(data.expires_in || 14400) * 1000;
  return cachedToken;
}

async function wixRequest(pathname, method, body, options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const token = await getWixAdminToken(env, fetchImpl);
  const response = await fetchImpl('https://www.wixapis.com' + pathname, {
    method,
    headers: {
      Authorization: token,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error('WIX_API_HTTP_' + response.status);
    error.details = data;
    throw error;
  }
  return data;
}

async function findMemberByEmail(email, options = {}) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) throw new Error('WIX_MEMBER_EMAIL_REQUIRED');
  const data = await wixRequest('/members/v1/members/query', 'POST', {
    fieldsets: ['FULL'],
    query: { filter: { loginEmail: normalized }, paging: { limit: 2, offset: 0 } }
  }, options);
  return Array.isArray(data.members) ? data.members.find(member =>
    String(member.loginEmail || '').toLowerCase() === normalized
  ) || null : null;
}

async function createOrApproveMember({ email, displayName }, options = {}) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) throw new Error('WIX_MEMBER_EMAIL_REQUIRED');
  let member = await findMemberByEmail(normalized, options);
  let created = false;

  if (!member) {
    const parts = String(displayName || '').trim().split(/\s+/).filter(Boolean);
    try {
      const result = await wixRequest('/members/v1/members', 'POST', {
        member: {
          loginEmail: normalized,
          ...(parts.length ? { contact: { firstName: parts[0], lastName: parts.slice(1).join(' ') } } : {})
        }
      }, options);
      member = result.member || null;
      created = Boolean(member && member.id);
    } catch (error) {
      if (!String(error.message).includes('WIX_API_HTTP_409')) throw error;
      member = await findMemberByEmail(normalized, options);
      if (!member) throw error;
    }
  }

  if (!member || !member.id) throw new Error('WIX_MEMBER_CREATE_OR_LOOKUP_FAILED');
  if (member.status === 'PENDING' || member.status === 'BLOCKED') {
    const result = await wixRequest('/members/v1/members/' + encodeURIComponent(member.id) + '/approve', 'POST', {}, options);
    member = result.member || { ...member, status: 'APPROVED' };
  }
  return { member, created };
}

async function sendSetPasswordEmail(email, options = {}) {
  const result = await wixRequest('/identity/members/v1/auth/members/send-set-password-email', 'POST', {
    email: String(email || '').trim().toLowerCase(),
    hideIgnoreMessage: false
  }, options);
  if (result.accepted !== true) throw new Error('WIX_PASSWORD_EMAIL_NOT_ACCEPTED');
  return result;
}

async function provisionPaidMember(order, options = {}) {
  const { member, created } = await createOrApproveMember({
    email: order.email,
    displayName: order.displayName
  }, options);
  const updated = { ...order, memberId: member.id, provisioningStatus: 'ACTIVE', provisionedAt: new Date().toISOString() };
  if (!order.passwordEmailSentAt && (!order.memberId || created)) {
    await sendSetPasswordEmail(order.email, options);
    updated.passwordEmailSentAt = new Date().toISOString();
  }
  return updated;
}

function clearTokenCache() {
  cachedToken = null;
  tokenExpiresAt = 0;
}

module.exports = {
  isWixAdminConfigured,
  getWixAdminToken,
  wixRequest,
  findMemberByEmail,
  createOrApproveMember,
  sendSetPasswordEmail,
  provisionPaidMember,
  clearTokenCache
};
