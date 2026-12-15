'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isWixAdminConfigured, provisionPaidMember, sendSetPasswordEmail } = require('./wix-members');

const FIRST_TIER_LIMIT = 30;
const FIRST_TIER_PRICE = 79.90;
const STANDARD_PRICE = 99.90;
const CHECKOUT_MINUTES = 60;
const WIX_MEMBER_URL = 'https://www.wixapis.com/members/v1/members/my?fieldsets=FULL';

// Accounts approved before paid subscriptions were introduced remain entitled.
const LEGACY_ACCESS_EMAILS = new Set([
  '8jsw69yvfg@privaterelay.appleid.com',
  'meneghelli1986@hotmail.com',
  'ronaldopalmeiras07@hotmail.com',
  'eliomar.ifsp@gmail.com',
  'ulysses.gomide@gmail.com',
  'brunohpaschoal@outlook.com'
]);

function isLegacyAccessMember(member) {
  const email = String(member && member.loginEmail || '').trim().toLowerCase();
  return Boolean(member && member.status === 'APPROVED' &&
    member.loginEmailVerified === true && LEGACY_ACCESS_EMAILS.has(email));
}

function money(value) {
  return Number(Number(value).toFixed(2));
}

function priceForPosition(position) {
  return position <= FIRST_TIER_LIMIT ? FIRST_TIER_PRICE : STANDARD_PRICE;
}

function selectEntitledOrder(memberOrders, now = Date.now()) {
  return memberOrders.find(item =>
    !item.accessReviewRequired &&
    item.provisioningStatus === 'ACTIVE' &&
    (
      item.status === 'ACTIVE' ||
      (item.status === 'TRIALING' && now < Date.parse(item.trialEndsAt || ''))
    )
  ) || memberOrders[0] || null;
}


function canRequestPasswordSetup(order, now = Date.now()) {
  if (!order || order.provisioningStatus !== 'ACTIVE' || order.accessReviewRequired) return false;
  if (order.status === 'ACTIVE') return true;
  return order.status === 'TRIALING' && now < Date.parse(order.trialEndsAt || '');
}

function nextDueDate(now = new Date()) {
  const next = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(next);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + '-' + values.month + '-' + values.day + ' 12:00:00';
}

function buildCheckoutPayload({ orderId, price, baseUrl, checkoutUrl, backendUrl, email, displayName, cpfCnpj, phone, postalCode, address, addressNumber, province, now }) {
  const safeBase = String(baseUrl || 'https://www.bitcoinci.com.br').replace(/\/+$/, '');
  const returnUrl = String(checkoutUrl || safeBase + '/').replace(/\/+$/, '');
  const statusBase = String(backendUrl || 'https://btc-cycle-push-backend.onrender.com').replace(/\/+$/, '');
  const orderQuery = '?orderId=' + encodeURIComponent(orderId);
  return {
    billingTypes: ['CREDIT_CARD'],
    chargeTypes: ['RECURRENT'],
    minutesToExpire: CHECKOUT_MINUTES,
    externalReference: orderId,
    callback: {
      cancelUrl: statusBase + '/api/billing/return' + orderQuery + '&result=cancelada',
      expiredUrl: statusBase + '/api/billing/return' + orderQuery + '&result=expirada',
      successUrl: statusBase + '/api/billing/return' + orderQuery + '&result=sucesso'
    },
    items: [{
      name: 'BTC Cycle Intelligence Mensal',
      description: '7 dias gratuitos para testar o BTC Cycle Intelligence. Depois, assinatura mensal recorrente no cartão.',
      quantity: 1,
      value: money(price)
    }],
    subscription: {
      cycle: 'MONTHLY',
      nextDueDate: nextDueDate(now)
    },
    customerData: {
      name: String(displayName || email).trim().slice(0, 30),
      email: String(email).toLowerCase(),
      cpfCnpj,
      phone,
      postalCode,
      address,
      addressNumber,
      province
    }
  };
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

function linkPendingOrderByCustomerEmail(orders, customerId, customerEmail, subscriptionId) {
  const normalizedCustomerId = String(customerId || '').trim();
  const normalizedEmail = String(customerEmail || '').trim().toLowerCase();
  if (!normalizedCustomerId || !normalizedEmail) return { linked: false, reason: 'missing_customer_identity' };

  const pendingStatuses = new Set([
    'CREATING',
    'PENDING_PAYMENT',
    'CHECKOUT_COMPLETED_AWAITING_PAYMENT'
  ]);
  const candidates = orders.filter(item =>
    String(item.email || '').trim().toLowerCase() === normalizedEmail &&
    pendingStatuses.has(item.status) &&
    (!item.subscriptionId || item.subscriptionId === subscriptionId) &&
    (!item.customerId || item.customerId === normalizedCustomerId)
  );

  if (candidates.length !== 1) {
    return {
      linked: false,
      reason: candidates.length ? 'ambiguous_pending_orders' : 'no_pending_order',
      candidateCount: candidates.length
    };
  }

  candidates[0].customerId = normalizedCustomerId;
  return { linked: true, orderId: candidates[0].orderId };
}

function applyAsaasEvent(orders, payload) {
  const event = String(payload && payload.event || '');
  const checkout = payload && payload.checkout;
  const subscription = payload && payload.subscription;
  const payment = payload && payload.payment;
  let order = null;

  if (checkout && checkout.id) {
    order = orders.find(item => item.checkoutId === checkout.id) || null;
  }
  if (!order && subscription && subscription.checkoutSession) {
    // Asaas subscription webhooks expose the Checkout session ID. This is the
    // exact checkout ID returned when our backend created the checkout, so it
    // safely disambiguates multiple historical orders sharing the same email.
    order = orders.find(item => item.checkoutId === subscription.checkoutSession) || null;
  }
  if (!order && subscription && subscription.id) {
    order = orders.find(item => item.subscriptionId === subscription.id) || null;
  }
  if (!order && payment && payment.id) {
    order = orders.find(item => item.lastPaymentId === payment.id) || null;
  }
  const externalReference =
    (subscription && subscription.externalReference) ||
    (payment && payment.externalReference) ||
    (checkout && checkout.externalReference);
  if (!order && externalReference) {
    order = orders.find(item => item.orderId === externalReference) || null;
  }
  if (!order && subscription && subscription.customer) {
    const matches = orders.filter(item =>
      item.customerId === subscription.customer &&
      (!item.subscriptionId || item.subscriptionId === subscription.id) &&
      ['CREATING', 'PENDING_PAYMENT', 'CHECKOUT_COMPLETED_AWAITING_PAYMENT', 'TRIALING', 'ACTIVE', 'PAID_AWAITING_REGISTRATION', 'PAID_AWAITING_OWNER_APPROVAL'].includes(item.status)
    );
    if (matches.length === 1) order = matches[0];
  }
  if (!order && payment && payment.subscription) {
    order = orders.find(item => item.subscriptionId === payment.subscription) || null;
  }
  if (!order && payment && payment.customer) {
    const matches = orders.filter(item =>
      item.customerId === payment.customer &&
      (!item.subscriptionId || item.subscriptionId === payment.subscription) &&
      ['CREATING', 'PENDING_PAYMENT', 'CHECKOUT_COMPLETED_AWAITING_PAYMENT', 'TRIALING', 'ACTIVE', 'PAID_AWAITING_REGISTRATION', 'PAID_AWAITING_OWNER_APPROVAL', 'PAYMENT_REVIEW_REQUIRED'].includes(item.status)
    );
    if (matches.length === 1) order = matches[0];
  }

  if (!order) return { matched: false, event };

  const now = new Date().toISOString();
  if (checkout && checkout.id) order.checkoutId = checkout.id;
  if (checkout && checkout.customer) order.customerId = checkout.customer;
  if (subscription && subscription.id) order.subscriptionId = subscription.id;
  if (subscription && subscription.customer) order.customerId = subscription.customer;
  order.lastEvent = event;
  order.updatedAt = now;

  if (event === 'CHECKOUT_PAID') {
    // For recurring checkouts, checkout completion alone does not prove the first subscription charge settled.
    order.checkoutStatus = 'PAID';
    if (!['ACTIVE', 'PAID_AWAITING_REGISTRATION', 'PAYMENT_REVIEW_REQUIRED'].includes(order.status)) {
      order.status = 'PENDING_PAYMENT';
    }
    order.accessReviewRequired = true;
  } else if (event === 'CHECKOUT_CANCELED' || event === 'CHECKOUT_EXPIRED') {
    if (order.status !== 'PAID_AWAITING_REGISTRATION' && order.status !== 'PAID_AWAITING_OWNER_APPROVAL' && order.status !== 'ACTIVE') {
      order.status = event === 'CHECKOUT_EXPIRED' ? 'EXPIRED' : 'CANCELED';
    }
  } else if (event === 'SUBSCRIPTION_CREATED') {
    order.subscriptionId = subscription && subscription.id || order.subscriptionId;
    order.customerId = subscription && subscription.customer || order.customerId;
    order.subscriptionStatus = subscription && subscription.status || 'ACTIVE';
    if (!['PAID_AWAITING_REGISTRATION', 'PAID_AWAITING_OWNER_APPROVAL', 'ACTIVE', 'PAYMENT_REVIEW_REQUIRED'].includes(order.status)) {
      order.status = 'PENDING_PAYMENT';
    }
  } else if (event === 'SUBSCRIPTION_INACTIVATED' || event === 'SUBSCRIPTION_DELETED') {
    order.subscriptionStatus = subscription && subscription.status || 'INACTIVE';
    order.status = 'INACTIVE';
    order.accessReviewRequired = true;
  } else if (event === 'SUBSCRIPTION_UPDATED') {
    order.subscriptionStatus = subscription && subscription.status || order.subscriptionStatus;
  } else if (event === 'PAYMENT_CONFIRMED' || event === 'PAYMENT_RECEIVED') {
    order.lastPaymentStatus = event;
    order.lastPaymentAt = now;
    order.lastPaymentId = payment && payment.id || order.lastPaymentId;
    order.paidAt = order.paidAt || now;
    if (order.provisioningStatus === 'ACTIVE') {
      order.status = 'ACTIVE';
      order.accessReviewRequired = false;
    } else {
      order.status = 'PAID_AWAITING_REGISTRATION';
      order.accessReviewRequired = true;
    }
  } else if (
    event === 'PAYMENT_OVERDUE' ||
    event === 'PAYMENT_DELETED' ||
    event === 'PAYMENT_REFUNDED' ||
    event === 'PAYMENT_PARTIALLY_REFUNDED' ||
    event === 'PAYMENT_CHARGEBACK_REQUESTED' ||
    event === 'PAYMENT_CHARGEBACK_DISPUTE' ||
    event === 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED' ||
    event === 'PAYMENT_REPROVED_BY_RISK_ANALYSIS'
  ) {
    order.lastPaymentStatus = event;
    order.lastPaymentId = payment && payment.id || order.lastPaymentId;
    order.status = 'PAYMENT_REVIEW_REQUIRED';
    order.accessReviewRequired = true;
  }
  return { matched: true, event, orderId: order.orderId, status: order.status };
}

function registerAsaasBillingRoutes(app, options = {}) {
  const dataDir = options.dataDir || path.join(process.cwd(), 'data');
  const persistFile = options.persistFile || (async () => false);
  const requireAdmin = options.requireAdmin || ((_req, res) => res.status(503).json({ error: 'admin_route_unavailable' }));
  const logger = options.logger || console;
  const ordersFile = path.join(dataDir, 'billing-orders.json');
  const eventsFile = path.join(dataDir, 'billing-events.json');
  fs.mkdirSync(dataDir, { recursive: true });

  let writeQueue = Promise.resolve();
  let checkoutQueue = Promise.resolve();
  const checkoutAttempts = new Map();
  const allowedCheckoutOrigins = [
    ...String(process.env.ALLOWED_ORIGIN || '').split(',').map(value => value.trim()).filter(Boolean),
    process.env.BTC_CYCLE_PUBLIC_URL || '',
    'https://bitcoinci.com.br',
    'https://www.bitcoinci.com.br'
  ].filter(Boolean);
  async function withCheckoutLock(work) {
    const previous = checkoutQueue;
    let release;
    checkoutQueue = new Promise(resolve => { release = resolve; });
    await previous.catch(() => {});
    try { return await work(); }
    finally { release(); }
  }
  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }
  function orders() { return readJson(ordersFile, []); }
  function events() { return readJson(eventsFile, []); }
  async function save(file, value) {
    const task = writeQueue.catch(() => {}).then(async () => {
      fs.writeFileSync(file, JSON.stringify(value, null, 2));
      const persisted = await persistFile(file);
      if (!persisted) throw new Error('BILLING_PERSISTENCE_FAILED');
    });
    writeQueue = task;
    return task;
  }
  function apiBase() {
    return process.env.ASAAS_ENV === 'production'
      ? 'https://api.asaas.com'
      : 'https://api-sandbox.asaas.com';
  }
  function storageHealthy() {
    if (typeof options.storageStatus !== 'function') return true;
    const state = options.storageStatus();
    return Boolean(state && state.persistenceEnabled);
  }
  function configured() {
    return Boolean(process.env.ASAAS_API_KEY && process.env.ASAAS_WEBHOOK_TOKEN &&
      String(process.env.ASAAS_WEBHOOK_TOKEN).length >= 32 &&
      isWixAdminConfigured() && storageHealthy());
  }
  function getCheckoutIdentity(req) {
    const origin = String(req.get('origin') || '');
    if (!origin || !allowedCheckoutOrigins.includes(origin)) {
      return { error: 'origin_not_allowed', status: 403 };
    }
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const previous = checkoutAttempts.get(key) || { start: now, count: 0 };
    if (now - previous.start > 10 * 60 * 1000) {
      previous.start = now;
      previous.count = 0;
    }
    previous.count++;
    checkoutAttempts.set(key, previous);
    if (previous.count > 6) return { error: 'checkout_rate_limited', status: 429 };

    const email = String(req.body && req.body.email || '').trim().toLowerCase();
    const displayName = String(req.body && req.body.name || '').trim().replace(/\s+/g, ' ');
    const digits = value => String(value || '').replace(/\D/g, '');
    const cpfCnpj = digits(req.body && req.body.cpfCnpj);
    const phone = digits(req.body && req.body.phone);
    const postalCode = digits(req.body && req.body.postalCode);
    const address = String(req.body && req.body.address || '').trim().replace(/\s+/g, ' ');
    const addressNumber = String(req.body && req.body.addressNumber || '').trim();
    const province = String(req.body && req.body.province || '').trim().replace(/\s+/g, ' ');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return { error: 'valid_email_required', status: 400 };
    }
    if (displayName.length < 2 || displayName.length > 100) {
      return { error: 'valid_name_required', status: 400 };
    }
    if (![11, 14].includes(cpfCnpj.length)) return { error: 'valid_cpf_cnpj_required', status: 400 };
    if (![10, 11].includes(phone.length)) return { error: 'valid_phone_required', status: 400 };
    if (postalCode.length !== 8) return { error: 'valid_postal_code_required', status: 400 };
    if (!address || address.length > 100) return { error: 'valid_address_required', status: 400 };
    if (!addressNumber || addressNumber.length > 20) return { error: 'valid_address_number_required', status: 400 };
    if (!province || province.length > 60) return { error: 'valid_province_required', status: 400 };
    return { email, displayName, cpfCnpj, phone, postalCode, address, addressNumber, province };
  }
  async function getAuthenticatedMember(req) {
    const authorization = String(req.get('authorization') || '');
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) return { error: 'member_session_required', status: 401 };
    const response = await fetch(WIX_MEMBER_URL, {
      method: 'GET',
      headers: { Authorization: match[1], Accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) return { error: 'invalid_member_session', status: 401 };
    const data = await response.json();
    const member = data && data.member;
    if (!member || !member.id || !member.loginEmail) return { error: 'member_identity_unavailable', status: 401 };
    if (member.status === 'BLOCKED') return { error: 'member_blocked', status: 403 };
    if (member.loginEmailVerified === false) return { error: 'email_verification_required', status: 403 };
    return { member };
  }
  async function asaasRequest(pathname, body) {
    const response = await fetch(apiBase() + pathname, {
      method: 'POST',
      headers: {
        access_token: process.env.ASAAS_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'BTC-Cycle-Intelligence/1.0'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error('ASAAS_HTTP_' + response.status);
      const apiErrors = Array.isArray(data.errors) ? data.errors : [];
      error.details = {
        errors: apiErrors.map(item => ({
          code: String(item.code || '').slice(0, 100),
          description: String(item.description || '').slice(0, 240)
        })),
        keyDiagnostics: {
          present: Boolean(process.env.ASAAS_API_KEY),
          startsWithSandboxPrefix: String(process.env.ASAAS_API_KEY || '').startsWith('$aact_hmlg_'),
          startsWithProductionPrefix: String(process.env.ASAAS_API_KEY || '').startsWith('$aact_prod_'),
          hasOuterWhitespace: String(process.env.ASAAS_API_KEY || '') !== String(process.env.ASAAS_API_KEY || '').trim()
        }
      };
      throw error;
    }
    return data;
  }

  async function asaasGet(pathname) {
    const response = await fetch(apiBase() + pathname, {
      method: 'GET',
      headers: {
        access_token: process.env.ASAAS_API_KEY,
        Accept: 'application/json',
        'User-Agent': 'BTC-Cycle-Intelligence/1.0'
      },
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error('ASAAS_HTTP_' + response.status);
      error.details = Array.isArray(data.errors) ? data.errors.map(item => ({
        code: String(item.code || '').slice(0, 100),
        description: String(item.description || '').slice(0, 240)
      })) : [];
      throw error;
    }
    return data;
  }

  app.get('/api/billing/config', (_req, res) => {
    const now = Date.now();
    const reserved = orders().filter(item =>
      Boolean(item.paidAt) ||
      ['TRIALING', 'PAID_AWAITING_REGISTRATION', 'PAID_AWAITING_OWNER_APPROVAL', 'PENDING_OWNER_APPROVAL', 'ACTIVE'].includes(item.status) ||
      (['CREATING', 'PENDING_PAYMENT'].includes(item.status) && Date.parse(item.expiresAt || '') > now)
    ).length;
    const slotsRemaining = Math.max(0, FIRST_TIER_LIMIT - reserved);
    res.set('Cache-Control', 'no-store').json({
      enabled: configured(),
      currency: 'BRL',
      billingCycle: 'MONTHLY',
      paymentMethod: 'CREDIT_CARD',
      launchPrice: FIRST_TIER_PRICE,
      launchSlots: FIRST_TIER_LIMIT,
      slotsRemaining,
      currentPrice: slotsRemaining > 0 ? FIRST_TIER_PRICE : STANDARD_PRICE,
      standardPrice: STANDARD_PRICE,
      bonus: 'E-book Bitcoin para as 30 primeiras assinaturas'
    });
  });

  app.post('/api/billing/checkout', async (req, res) => {
    if (!configured()) return res.status(503).json({ error: 'billing_not_configured' });
    try {
      const identity = getCheckoutIdentity(req);
      if (identity.error) return res.status(identity.status).json({ error: identity.error });
      const { email, displayName, cpfCnpj, phone, postalCode, address, addressNumber, province } = identity;
      const reservation = await withCheckoutLock(async () => {
        const currentOrders = orders();
        const existing = currentOrders.find(item =>
          item.email === email &&
          ['CREATING', 'PENDING_PAYMENT', 'TRIALING', 'PAID_AWAITING_REGISTRATION', 'PAID_AWAITING_OWNER_APPROVAL', 'PENDING_OWNER_APPROVAL', 'ACTIVE'].includes(item.status) &&
          (item.status !== 'CREATING' && item.status !== 'PENDING_PAYMENT' || Date.parse(item.expiresAt || '') > Date.now())
        );
        if (existing && existing.checkoutUrl && ['CREATING', 'PENDING_PAYMENT'].includes(existing.status)) {
          return { kind: 'reuse', order: existing };
        }
        if (existing && existing.status === 'CREATING') {
          return { kind: 'in_progress' };
        }
        if (existing) {
          return { kind: 'already_registered', status: existing.status };
        }

        const reserved = currentOrders.filter(item =>
          Boolean(item.paidAt) ||
          ['TRIALING', 'PAID_AWAITING_REGISTRATION', 'PAID_AWAITING_OWNER_APPROVAL', 'PENDING_OWNER_APPROVAL', 'ACTIVE'].includes(item.status) ||
          (['CREATING', 'PENDING_PAYMENT'].includes(item.status) && Date.parse(item.expiresAt || '') > Date.now())
        ).length;
        const price = priceForPosition(reserved + 1);
        const orderId = crypto.randomUUID();
        const now = new Date();
        const order = {
          orderId,
          memberId: null,
          email,
          displayName,
          price,
          currency: 'BRL',
          cycle: 'MONTHLY',
          tier: reserved < FIRST_TIER_LIMIT ? 'FOUNDING_30' : 'STANDARD',
          status: 'CREATING',
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + CHECKOUT_MINUTES * 60 * 1000).toISOString(),
          accessReviewRequired: false
        };
        currentOrders.push(order);
        await save(ordersFile, currentOrders);
        return { kind: 'created', order, price, reserved };
      });
      if (reservation.kind === 'reuse') {
        return res.json({
          ok: true,
          checkoutUrl: reservation.order.checkoutUrl,
          price: reservation.order.price,
          reused: true,
          orderId: reservation.order.orderId
        });
      }
      if (reservation.kind === 'in_progress') {
        return res.status(409).json({ error: 'checkout_in_progress', message: 'Seu checkout já está sendo preparado. Aguarde alguns segundos e tente novamente.' });
      }
      if (reservation.kind === 'already_registered') {
        return res.status(409).json({ error: 'subscription_already_registered', status: reservation.status });
      }
      const { order, price, reserved } = reservation;
      const orderId = order.orderId;
      const now = new Date(order.createdAt);
      const payload = buildCheckoutPayload({
        orderId,
        price,
        baseUrl: process.env.BTC_CYCLE_PUBLIC_URL,
        checkoutUrl: process.env.BTC_CYCLE_CHECKOUT_URL,
        backendUrl: process.env.BTC_CYCLE_BACKEND_URL,
        email,
        displayName,
        cpfCnpj,
        phone,
        postalCode,
        address,
        addressNumber,
        province,
        now
      });
      try {
        const result = await asaasRequest('/v3/checkouts', payload);
        if (!result || !result.id || !result.link) throw new Error('ASAAS_CHECKOUT_RESPONSE_INVALID');
        const latest = orders();
        const saved = latest.find(item => item.orderId === orderId);
        if (saved) {
          saved.checkoutId = result.id;
          saved.checkoutUrl = result.link;
          saved.status = 'PENDING_PAYMENT';
          saved.updatedAt = new Date().toISOString();
          await save(ordersFile, latest);
        }
        return res.status(201).json({
          ok: true,
          orderId,
          checkoutUrl: result.link,
          price,
          tier: order.tier,
          billingCycle: 'MONTHLY',
          expiresAt: order.expiresAt,
          first30SlotsRemaining: Math.max(0, FIRST_TIER_LIMIT - reserved - (order.tier === 'FOUNDING_30' ? 1 : 0))
        });
      } catch (error) {
        const latest = orders();
        const index = latest.findIndex(item => item.orderId === orderId);
        if (index >= 0) latest.splice(index, 1);
        await save(ordersFile, latest).catch(() => {});
        throw error;
      }
    } catch (error) {
      logger.error('Asaas checkout creation failed:', error.message, JSON.stringify(error.details || {}));
      const descriptions = (error.details && Array.isArray(error.details.errors) ? error.details.errors : []).map(item => String(item.description || ''));
      const invalidCpf = descriptions.some(item => /cpfCnpj.*inválid|cpf.*inválid/i.test(item));
      const invalidName = descriptions.some(item => /campo name.*30 caracteres/i.test(item));
      if (invalidCpf) {
        return res.status(400).json({ error: 'valid_cpf_cnpj_required', message: 'O CPF ou CNPJ informado não foi aceito. Confira os números e tente novamente.' });
      }
      if (invalidName) {
        return res.status(400).json({ error: 'valid_name_required', message: 'Informe o nome do titular com até 30 caracteres.' });
      }
      res.status(502).json({ error: 'checkout_creation_failed', message: 'Não foi possível iniciar o checkout. Tente novamente.' });
    }
  });

  const firstAccessAttempts = new Map();
  app.post('/api/billing/first-access', async (req, res) => {
    const email = String(req.body && req.body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'valid_email_required' });
    }
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const previous = firstAccessAttempts.get(key) || { start: now, count: 0 };
    if (now - previous.start > 15 * 60 * 1000) {
      previous.start = now;
      previous.count = 0;
    }
    previous.count++;
    firstAccessAttempts.set(key, previous);
    if (previous.count > 3) {
      return res.status(429).json({ error: 'first_access_rate_limited' });
    }
    const eligible = orders().some(item =>
      String(item.email || '').trim().toLowerCase() === email &&
      canRequestPasswordSetup(item, now)
    );
    if (!eligible) {
      // Same response for unknown and ineligible emails to avoid account enumeration.
      return res.status(200).json({
        ok: true,
        message: 'Se a assinatura estiver ativa, enviaremos as instruções de primeiro acesso.'
      });
    }
    try {
      await sendSetPasswordEmail(email);
      return res.status(200).json({
        ok: true,
        message: 'Se a assinatura estiver ativa, enviaremos as instruções de primeiro acesso.'
      });
    } catch (error) {
      logger.error('Wix first-access password email failed:', error.message);
      return res.status(502).json({ error: 'first_access_email_unavailable' });
    }
  });

  app.get('/api/billing/public-status', (req, res) => {
    const orderId = String(req.query.orderId || '');
    if (!/^[0-9a-f-]{36}$/i.test(orderId)) return res.status(400).json({ error: 'invalid_order_id' });
    const order = orders().find(item => item.orderId === orderId);
    if (!order) return res.status(404).json({ error: 'order_not_found' });
    const trialActive = order.status === 'TRIALING' &&
      order.provisioningStatus === 'ACTIVE' &&
      !order.accessReviewRequired &&
      Date.now() < Date.parse(order.trialEndsAt || '');
    const paidActive = order.status === 'ACTIVE' &&
      order.provisioningStatus === 'ACTIVE' &&
      !order.accessReviewRequired;
    const hasAccess = Boolean(trialActive || paidActive);
    const trialEndLabel = order.trialEndsAt
      ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' }).format(new Date(order.trialEndsAt))
      : null;
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      status: trialActive ? 'TRIALING' : (order.status === 'TRIALING' ? 'TRIAL_EXPIRED' : order.status),
      paid: Boolean(order.paidAt),
      hasAccess,
      trialEndsAt: order.trialEndsAt || null,
      provisioningStatus: order.provisioningStatus || 'PENDING',
      message: trialActive
        ? 'Seu teste gratuito de 7 dias está ativo. A primeira cobrança recorrente está programada para ' + trialEndLabel + '.'
        : paidActive
          ? 'Pagamento confirmado e acesso ativado.'
          : order.paidAt
            ? 'Pagamento recebido. Estamos confirmando a ativação do acesso.'
            : order.status === 'TRIALING' || order.status === 'TRIAL_EXPIRED'
              ? 'Seu período de teste terminou. O acesso será retomado após a confirmação da cobrança.'
              : 'Aguardando a criação da assinatura e a liberação do teste gratuito pelo Asaas.'
    });
  });

  app.get('/api/billing/return', (req, res) => {
    const orderId = String(req.query.orderId || '');
    if (!/^[0-9a-f-]{36}$/i.test(orderId)) return res.status(400).send('Pedido inválido.');
    res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html>
<html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Assinatura | BTC Cycle Intelligence</title>
<style>
body{margin:0;background:#07111f;color:#eef4ff;font:16px system-ui,sans-serif;display:grid;min-height:100vh;place-items:center}
main{width:min(90%,520px);box-sizing:border-box;background:#101e30;border:1px solid #26384d;border-radius:22px;padding:28px;text-align:center}
h1{font-size:25px}p{color:#bac8d8;line-height:1.6} .mark{font-size:44px;color:#e8c36e}
a{color:#f2d48c}.primary{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;margin:12px 0 8px;padding:15px 24px;width:100%;border-radius:12px;background:linear-gradient(110deg,#1477cf,#2499df);color:#fff;text-decoration:none;font-weight:750;letter-spacing:.02em;box-shadow:0 8px 24px rgba(20,119,207,.22)}.primary[hidden]{display:none}small{color:#91a4b8}
</style><main><div class="mark">₿</div><h1 id="title">Recebemos seu retorno</h1><p id="message">Consultando a confirmação do Asaas e a ativação da sua conta...</p><p><small>BTC Cycle Intelligence</small></p><p><a id="appButton" class="primary" href="https://headless-tlsmzediahg-8jsw69yvfg-140a.wix-site-host.com/" hidden>Acessar meu aplicativo</a></p><p id="accessHint" hidden><small>Entre com o mesmo e-mail utilizado na assinatura. Se ainda não criou sua conta, escolha “Criar conta”, defina sua senha e confirme o código de 6 dígitos enviado ao seu e-mail. Cadastros antigos podem usar a opção de primeiro acesso.</small></p><p><a href="https://www.bitcoinci.com.br/">Voltar ao site</a></p></main>
<script>
const orderId=${JSON.stringify(orderId)};
let redirectedToFirstAccess = false;
async function check(){
 try{
  const response=await fetch('/api/billing/public-status?orderId='+encodeURIComponent(orderId),{cache:'no-store'});
  const data=await response.json();
  if(!response.ok) throw new Error('Não foi possível consultar o pedido.');
  const title=document.getElementById('title'), message=document.getElementById('message');
  if(data.hasAccess){
   if(data.status==='TRIALING'){
    title.textContent='Seu teste gratuito começou!';
    message.textContent='Agora vamos levar você para criar sua conta e definir sua senha.';
   }else{
    title.textContent='Assinatura ativada!';
    message.textContent='Pagamento confirmado. Agora vamos levar você para criar sua conta.';
   }
   const firstAccessUrl='https://headless-tlsmzediahg-8jsw69yvfg-140a.wix-site-host.com/?firstAccess=1';
   const appButton=document.getElementById('appButton');
   appButton.href=firstAccessUrl;
   appButton.textContent='Criar minha conta';
   appButton.hidden=false;
   document.getElementById('accessHint').hidden=true;
   if(!redirectedToFirstAccess){
    redirectedToFirstAccess=true;
    window.setTimeout(()=>window.location.replace(firstAccessUrl),900);
   }
   return;
  }
  title.textContent=data.paid?'Pagamento confirmado':'Pedido em processamento';
  message.textContent=data.message;
 }catch(e){document.getElementById('message').textContent=e.message;}
}
check();setInterval(check,5000);
</script></html>`);
  });

  app.get('/api/billing/status', async (req, res) => {
    try {
      const identity = await getAuthenticatedMember(req);
      if (identity.error) return res.status(identity.status).json({ error: identity.error });
      if (isLegacyAccessMember(identity.member)) {
        return res.set('Cache-Control', 'no-store').json({
          ok: true,
          status: 'LEGACY',
          accessType: 'LEGACY',
          hasAccess: true,
          accessReviewRequired: false,
          message: 'Acesso legado autorizado. Nenhuma assinatura é necessária.'
        });
      }
      const memberOrders = orders().filter(item => item.email === String(identity.member.loginEmail).trim().toLowerCase())
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      const latest = selectEntitledOrder(memberOrders);
      res.set('Cache-Control', 'no-store').json({
        ok: true,
        status: latest && latest.status === 'TRIALING' && Date.now() >= Date.parse(latest.trialEndsAt || '') ? 'TRIAL_EXPIRED' : (latest ? latest.status : 'NO_SUBSCRIPTION'),
        price: latest ? latest.price : null,
        tier: latest ? latest.tier : null,
        accessReviewRequired: Boolean(latest && latest.accessReviewRequired),
        hasAccess: Boolean(latest && (
          (latest.status === 'ACTIVE' && !latest.accessReviewRequired && latest.provisioningStatus === 'ACTIVE') ||
          (latest.status === 'TRIALING' && !latest.accessReviewRequired && latest.provisioningStatus === 'ACTIVE' && Date.now() < Date.parse(latest.trialEndsAt || ''))
        )),
        trialEndsAt: latest ? latest.trialEndsAt || null : null,
        lastPaymentStatus: latest ? latest.lastPaymentStatus || null : null
      });
    } catch (_error) {
      res.status(502).json({ error: 'billing_status_unavailable' });
    }
  });

  app.post('/api/webhooks/asaas', async (req, res) => {
    const supplied = req.get('asaas-access-token') || '';
    if (!process.env.ASAAS_WEBHOOK_TOKEN || !safeEqual(supplied, process.env.ASAAS_WEBHOOK_TOKEN)) {
      return res.status(401).json({ error: 'invalid_webhook_token' });
    }
    const payload = req.body || {};
    if (!payload.id || !payload.event) return res.status(400).json({ error: 'invalid_event' });
    try {
      const seen = events();
      const wasSeen = seen.includes(payload.id);
      const currentOrders = orders();
      // A recurring subscription-created event may omit externalReference and arrive before
      // checkout/customer events. Resolve its Asaas customer to the unique pending order by email.
      if (payload.event === 'SUBSCRIPTION_CREATED' && payload.subscription && payload.subscription.customer) {
        const customerId = String(payload.subscription.customer);
        const subscriptionId = String(payload.subscription.id || '');
        const customer = await asaasGet('/v3/customers/' + encodeURIComponent(customerId));
        const customerEmail = String(customer.email || '').trim().toLowerCase();
        const hasExactCheckoutMatch = Boolean(
          payload.subscription.checkoutSession &&
          currentOrders.some(item => item.checkoutId === payload.subscription.checkoutSession)
        );
        if (!hasExactCheckoutMatch) {
          const linkResult = linkPendingOrderByCustomerEmail(
            currentOrders,
            customerId,
            customerEmail,
            subscriptionId
          );
          if (!linkResult.linked && linkResult.reason === 'ambiguous_pending_orders') {
            logger.warn('Asaas subscription customer matched multiple pending orders:', customerId, customerEmail);
          }
        }
      }
      const outcome = applyAsaasEvent(currentOrders, payload);
      if (wasSeen) {
        const existingOrder = outcome.matched
          ? currentOrders.find(item => item.orderId === outcome.orderId)
          : null;
        // A duplicate event is only safely ignorable when the entitlement itself
        // is complete. Provisioning alone is insufficient: older/partial webhook
        // runs can leave the order PENDING_PAYMENT with provisioning ACTIVE.
        const alreadyProvisioned =
          payload.event === 'SUBSCRIPTION_CREATED' &&
          existingOrder &&
          existingOrder.subscriptionId === payload.subscription?.id &&
          existingOrder.provisioningStatus === 'ACTIVE' &&
          ['TRIALING', 'ACTIVE'].includes(existingOrder.status) &&
          existingOrder.accessReviewRequired !== true &&
          (existingOrder.status !== 'TRIALING' ||
            Date.now() < Date.parse(existingOrder.trialEndsAt || ''));
        const alreadyPaid =
          ['PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(payload.event) &&
          existingOrder &&
          existingOrder.lastPaymentId === payload.payment?.id &&
          existingOrder.provisioningStatus === 'ACTIVE' &&
          existingOrder.status === 'ACTIVE' &&
          existingOrder.accessReviewRequired !== true;
        if (alreadyProvisioned || alreadyPaid || !outcome.matched) {
          return res.status(200).json({ received: true, duplicate: true });
        }
      }
      if (outcome.matched && ['SUBSCRIPTION_CREATED', 'PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED'].includes(payload.event)) {
        const order = currentOrders.find(item => item.orderId === outcome.orderId);
        if (order) {
          const provisioned = await provisionPaidMember(order);
          if (payload.event === 'SUBSCRIPTION_CREATED') {
            const trialStartedAt = order.trialStartedAt || order.createdAt || new Date().toISOString();
            const trialEndsAt = order.trialEndsAt || new Date(new Date(trialStartedAt).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
            Object.assign(order, provisioned, {
              status: Date.now() < Date.parse(trialEndsAt) ? 'TRIALING' : 'TRIAL_EXPIRED',
              trialStartedAt,
              trialEndsAt,
              accessReviewRequired: Date.now() >= Date.parse(trialEndsAt),
              provisioningStatus: 'ACTIVE'
            });
          } else {
            Object.assign(order, provisioned, {
              status: 'ACTIVE',
              paidAt: order.paidAt || new Date().toISOString(),
              accessReviewRequired: false,
              provisioningStatus: 'ACTIVE'
            });
          }
        }
      }
      await save(ordersFile, currentOrders);
      // Keep unmatched events replayable: a later checkout/order reconciliation may
      // make the same Asaas event resolvable.
      if (outcome.matched) {
        const nextEvents = [...seen, payload.id].slice(-5000);
        await save(eventsFile, nextEvents);
      }
      if (!outcome.matched) logger.warn('Asaas webhook without matching order:', payload.event, payload.id);
      return res.status(200).json({ received: true, matched: outcome.matched, status: outcome.matched ? (currentOrders.find(item => item.orderId === outcome.orderId)?.status || null) : null });
    } catch (error) {
      logger.error('Asaas webhook persistence failed:', error.message);
      return res.status(503).json({ error: 'webhook_persistence_failed' });
    }
  });

  app.post('/api/admin/billing/reconcile', requireAdmin, async (req, res) => {
    const email = String(req.body && req.body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'valid_email_required' });
    }
    try {
      const customerResult = await asaasGet('/v3/customers?email=' + encodeURIComponent(email));
      const customers = Array.isArray(customerResult.data) ? customerResult.data : [];
      const customerMatches = customers.filter(item => String(item.email || '').trim().toLowerCase() === email);
      if (customerMatches.length !== 1) {
        return res.status(customerMatches.length ? 409 : 404).json({
          ok: false, stage: 'customer', matches: customerMatches.length,
          message: customerMatches.length ? 'Mais de um cliente Asaas usa este e-mail. Nenhuma conta foi ativada.' : 'Cliente não encontrado na conta Asaas configurada.'
        });
      }
      const customer = customerMatches[0];
      const subscriptionResult = await asaasGet('/v3/subscriptions?customer=' + encodeURIComponent(customer.id));
      const subscriptions = Array.isArray(subscriptionResult.data) ? subscriptionResult.data : [];
      const currentOrders = orders();
      const matchingOrders = currentOrders.filter(item => String(item.email || '').trim().toLowerCase() === email);
      const requestedOrderId = String(req.body && req.body.orderId || '').trim();
      const requestedSubscriptionId = String(req.body && req.body.subscriptionId || '').trim();
      let orderCandidates = matchingOrders;
      if (requestedOrderId) {
        orderCandidates = orderCandidates.filter(item => item.orderId === requestedOrderId);
      }
      if (requestedSubscriptionId) {
        orderCandidates = orderCandidates.filter(item => !item.subscriptionId || item.subscriptionId === requestedSubscriptionId);
      }
      if (orderCandidates.length !== 1) {
        return res.status(409).json({
          ok: false, stage: 'order_match', customerId: customer.id,
          subscriptionsFound: subscriptions.length, matchingOrders: matchingOrders.length,
          eligibleOrderMatches: orderCandidates.length,
          message: orderCandidates.length
            ? 'Mais de um pedido corresponde aos dados informados. Informe o identificador exato do pedido e da assinatura. Nenhuma conta foi ativada.'
            : 'Não foi possível identificar um único pedido correspondente. Informe o identificador exato do pedido e da assinatura. Nenhuma conta foi ativada.'
        });
      }
      const order = orderCandidates[0];
      const candidates = [];
      const subscriptionDiagnostics = [];
      for (const subscription of subscriptions) {
        const paymentResult = await asaasGet('/v3/payments?subscription=' + encodeURIComponent(subscription.id));
        const payments = Array.isArray(paymentResult.data) ? paymentResult.data : [];
        subscriptionDiagnostics.push({
          id: subscription.id || null,
          status: subscription.status || null,
          nextDueDate: subscription.nextDueDate || null,
          payments: payments.map(payment => ({
            status: payment.status || null,
            value: Number.isFinite(Number(payment.value)) ? Number(payment.value) : null
          }))
        });
        const settledPayments = payments.filter(payment =>
          ['CONFIRMED', 'RECEIVED'].includes(String(payment.status || '').toUpperCase()) &&
          money(payment.value) === money(order.price)
        );
        const todaySaoPaulo = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit'
        }).format(new Date());
        const nextDueDate = String(subscription.nextDueDate || '');
        const validTrial = String(subscription.status || '').toUpperCase() === 'ACTIVE' &&
          /^\\d{4}-\\d{2}-\\d{2}$/.test(nextDueDate) &&
          nextDueDate > todaySaoPaulo &&
          payments.every(payment => ['PENDING', 'AWAITING_RISK_ANALYSIS'].includes(String(payment.status || '').toUpperCase()));
        if (settledPayments.length || validTrial) {
          candidates.push({ subscription, settledPayments, validTrial });
        }
      }
      const eligibleCandidates = requestedSubscriptionId
        ? candidates.filter(item => item.subscription.id === requestedSubscriptionId)
        : candidates;
      if (eligibleCandidates.length !== 1) {
        return res.status(eligibleCandidates.length ? 409 : 404).json({
          ok: false, stage: 'subscription_match', customerId: customer.id,
          eligibleSubscriptions: eligibleCandidates.length, subscriptionsFound: subscriptions.length,
          message: eligibleCandidates.length
            ? 'Mais de uma assinatura elegível foi localizada. Nenhuma conta foi ativada.'
            : 'A assinatura informada não corresponde a uma assinatura ativa e elegível deste cliente. Nenhuma conta foi ativada.',
          subscriptionDiagnostics
        });
      }
      const selected = eligibleCandidates[0];
      if (order.subscriptionId && order.subscriptionId !== selected.subscription.id) {
        return res.status(409).json({
          ok: false, stage: 'subscription_conflict', orderId: order.orderId,
          message: 'O pedido já está vinculado a outra assinatura. Nenhuma conta foi ativada.'
        });
      }
      const settled = selected.settledPayments
        .sort((a, b) => String(a.confirmedDate || a.paymentDate || '').localeCompare(String(b.confirmedDate || b.paymentDate || '')))
        .at(-1);
      order.customerId = customer.id;
      order.subscriptionId = selected.subscription.id;
      order.subscriptionStatus = selected.subscription.status || order.subscriptionStatus;
      if (settled) {
        order.lastPaymentId = settled.id;
        order.lastPaymentStatus = settled.status;
        order.lastPaymentAt = settled.confirmedDate || settled.clientPaymentDate || settled.paymentDate || new Date().toISOString();
        order.paidAt = order.paidAt || order.lastPaymentAt;
      }
      let trialStartedAt = null;
      let trialEndsAt = null;
      if (!settled) {
        trialStartedAt = order.trialStartedAt || order.createdAt || new Date().toISOString();
        const dueDate = String(selected.subscription.nextDueDate);
        trialEndsAt = order.trialEndsAt || new Date(dueDate + 'T12:00:00-03:00').toISOString();
        if (!Number.isFinite(Date.parse(trialEndsAt)) || Date.now() >= Date.parse(trialEndsAt)) {
          return res.status(409).json({
            ok: false, stage: 'trial_expired', orderId: order.orderId,
            message: 'A próxima cobrança não está mais no futuro. Nenhum acesso de teste foi liberado.'
          });
        }
      }
      const provisioned = await provisionPaidMember(order);
      if (settled) {
        Object.assign(order, provisioned, {
          status: 'ACTIVE', accessReviewRequired: false,
          provisioningStatus: 'ACTIVE', reconciledAt: new Date().toISOString()
        });
      } else {
        Object.assign(order, provisioned, {
          status: 'TRIALING', trialStartedAt, trialEndsAt,
          accessReviewRequired: false, provisioningStatus: 'ACTIVE',
          reconciledAt: new Date().toISOString()
        });
      }
      await save(ordersFile, currentOrders);
      return res.json({
        ok: true, reconciled: true, email, orderId: order.orderId,
        subscriptionStatus: order.subscriptionStatus,
        paymentStatus: order.lastPaymentStatus || null,
        accessMode: settled ? 'PAID' : 'TRIALING',
        provisioningStatus: order.provisioningStatus, hasAccess: true,
        appAccessEmailStatus: order.appAccessEmailStatus || null
      });
    } catch (error) {
      logger.error('Asaas billing reconciliation failed:', error.message, JSON.stringify(error.details || {}));
      return res.status(502).json({ ok: false, error: 'billing_reconciliation_failed' });
    }
  });

  app.get('/api/admin/billing/orders', requireAdmin, (_req, res) => {
    const all = orders().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.set('Cache-Control', 'no-store').json({
      count: all.length,
      paid: all.filter(item => Boolean(item.paidAt)).length,
      orders: all.map(({ orderId, memberId, email, price, tier, status, createdAt, paidAt, subscriptionId, lastPaymentStatus, accessReviewRequired }) => ({
        orderId, memberId, email, price, tier, status, createdAt, paidAt: paidAt || null,
        subscriptionId: subscriptionId || null,
        lastPaymentStatus: lastPaymentStatus || null,
        accessReviewRequired: Boolean(accessReviewRequired)
      }))
    });
  });
}

module.exports = {
  registerAsaasBillingRoutes,
  priceForPosition,
  selectEntitledOrder,
  canRequestPasswordSetup,
  isLegacyAccessMember,
  buildCheckoutPayload,
  applyAsaasEvent,
  linkPendingOrderByCustomerEmail,
  safeEqual
};
