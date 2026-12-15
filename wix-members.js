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
      ...(env.WIX_SITE_ID ? { 'wix-site-id': env.WIX_SITE_ID } : {}),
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
  const env = options.env || process.env;
  const normalized = String(email || '').trim().toLowerCase();
  if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(normalized)) {
    throw new Error('WIX_PASSWORD_EMAIL_INVALID');
  }
  const appUrl = String(env.BTC_CYCLE_APP_URL || '').trim().replace(/\\/+$/, '');
  if (!appUrl || !appUrl.startsWith('https://')) throw new Error('BTC_CYCLE_APP_URL_MISSING');
  if (!env.WIX_CLIENT_ID) throw new Error('WIX_CLIENT_ID_MISSING');

  // Headless sites must use the Headless Recovery API, which generates a
  // Wix-managed reset page and binds its post-reset redirect to this OAuth app.
  // The Members send-set-password endpoint does not provide that Headless
  // redirect context and can send members into a blank/incorrect destination.
  return await wixRequest('/_api/iam/recovery/v1/send-email', 'POST', {
    email: normalized,
    language: 'pt',
    redirect: {
      url: appUrl + '/',
      clientId: env.WIX_CLIENT_ID
    }
  }, options);
}

async function sendAppAccessEmail(email, displayName, orderId, options = {}) {
  const env = options.env || process.env;
  const normalized = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw new Error('WIX_APP_ACCESS_EMAIL_INVALID');
  const appUrl = String(env.BTC_CYCLE_APP_URL || '').trim().replace(/\/+$/, '');
  if (!appUrl || !appUrl.startsWith('https://')) throw new Error('BTC_CYCLE_APP_URL_MISSING');
  if (!env.WIX_SITE_ID) throw new Error('WIX_SITE_ID_MISSING');
  const safeName = String(displayName || '').trim().replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[character]));
  const subject = 'Seu acesso ao BTC Cycle Intelligence está pronto';
  const html = '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;padding:28px 12px;background:#07111f;color:#eef4ff;font-family:Arial,sans-serif"><main style="max-width:560px;margin:0 auto;padding:32px 26px;border:1px solid #31435a;border-radius:18px;background:#101e30"><div style="color:#e8c36e;font-size:13px;font-weight:800;letter-spacing:2px">BTC CYCLE INTELLIGENCE</div><h1 style="font-size:25px;line-height:1.25">Seu acesso está pronto</h1><p style="color:#c3cfdd;line-height:1.7">Olá' + (safeName ? ' ' + safeName : '') + ', sua assinatura foi registrada e seu acesso ao aplicativo está preparado.</p><p style="color:#c3cfdd;line-height:1.7">Abra o aplicativo pelo botão abaixo. Na tela de acesso, informe <strong>o mesmo e-mail usado na assinatura</strong> e selecione <strong>Criar senha / Primeiro acesso</strong> para receber as instruções seguras de criação da sua senha.</p><p style="margin:28px 0"><a href="' + appUrl + '/" style="display:inline-block;padding:15px 24px;border-radius:10px;background:#d9b66e;color:#111820;text-decoration:none;font-weight:800">ACESSAR O APLICATIVO</a></p><p style="color:#91a4b8;font-size:12px;line-height:1.6">Se o botão não abrir, copie este endereço para o navegador:<br><a style="color:#e8c36e" href="' + appUrl + '/">' + appUrl + '/</a></p><p style="color:#91a4b8;font-size:12px">Se você não reconhece esta assinatura, ignore esta mensagem.</p></main></body></html>';
  const textContent = 'Seu acesso ao BTC Cycle Intelligence está pronto. Abra ' + appUrl + '/ e informe o mesmo e-mail usado na assinatura. Depois, selecione "Criar senha / Primeiro acesso" para receber as instruções seguras de criação da senha.';
  const body = {
    emailTransmission: {
      emailSubject: subject,
      emailHtmlContent: html,
      emailTextContent: textContent,
      senderName: 'BTC Cycle Intelligence',
      toRecipients: [{ emailAddress: normalized }],
      type: 'TRANSACTIONAL'
    },
    ...(orderId ? { idempotencyKey: orderId } : {})
  };
  const result = await wixRequest('/emails/transmissions/v1/email-transmissions/send', 'POST', body, options);
  const transmission = result && result.emailTransmission;
  if (!transmission || !transmission.id || transmission.status !== 'ACCEPTED') {
    throw new Error('WIX_APP_ACCESS_EMAIL_NOT_ACCEPTED');
  }
  return { id: transmission.id, status: transmission.status };
}

async function provisionPaidMember(order, options = {}) {
  const { member, created } = await createOrApproveMember({
    email: order.email,
    displayName: order.displayName
  }, options);
  const updated = { ...order, memberId: member.id, provisioningStatus: 'ACTIVE', provisionedAt: new Date().toISOString() };
  if (!order.appAccessEmailSentAt) {
    try {
      const transmission = await sendAppAccessEmail(order.email, order.displayName, order.orderId, options);
      updated.appAccessEmailSentAt = new Date().toISOString();
      updated.appAccessEmailTransmissionId = transmission.id;
      updated.appAccessEmailStatus = transmission.status;
      delete updated.appAccessEmailError;
    } catch (error) {
      // Member provisioning and trial activation must not be rolled back just
      // because the separate welcome email failed. The subscriber can still
      // request the secure Wix password-setup email from the app.
      updated.appAccessEmailStatus = 'FAILED';
      updated.appAccessEmailError = String(error && error.message || 'APP_ACCESS_EMAIL_FAILED').slice(0, 160);
    }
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
  sendAppAccessEmail,
  provisionPaidMember,
  clearTokenCache
};
