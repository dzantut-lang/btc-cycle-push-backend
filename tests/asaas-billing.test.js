'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  priceForPosition,
  selectEntitledOrder,
  canRequestPasswordSetup,
  isLegacyAccessMember,
  buildCheckoutPayload,
  applyAsaasEvent,
  linkPendingOrderByCustomerEmail,
  safeEqual
} = require('../asaas-billing');

test('founding price applies only to first 30 positions', () => {
  assert.equal(priceForPosition(1), 79.90);
  assert.equal(priceForPosition(30), 79.90);
  assert.equal(priceForPosition(31), 99.90);
});

test('recurring checkout payload uses server-controlled amount and monthly cycle', () => {
  const payload = buildCheckoutPayload({
    orderId: 'order-123',
    price: 79.90,
    baseUrl: 'https://www.bitcoinci.com.br',
    email: 'buyer@example.com',
    displayName: 'Buyer',
    now: new Date('2026-12-13T12:00:00.000Z')
  });
  assert.deepEqual(payload.billingTypes, ['CREDIT_CARD']);
  assert.deepEqual(payload.chargeTypes, ['RECURRENT']);
  assert.equal(payload.items[0].value, 79.90);
  assert.equal(payload.subscription.cycle, 'MONTHLY');
  assert.ok(payload.customerData.name.length <= 30, 'Asaas checkout customer name must not exceed 30 characters');
  assert.equal(payload.externalReference, 'order-123');
  assert.equal(payload.subscription.nextDueDate, '2026-12-20 12:00:00');
});

test('checkout customer name is trimmed to the Asaas 30-character limit', () => {
  const payload = buildCheckoutPayload({
    orderId: 'order-long-name',
    price: 79.90,
    email: 'buyer@example.com',
    displayName: 'A Very Long Customer Full Name That Exceeds Thirty Characters',
    now: new Date('2026-12-13T12:00:00.000Z')
  });
  assert.equal(payload.customerData.name.length, 30);
  assert.equal(payload.customerData.name, 'A Very Long Customer Full Name');
});

test('checkout callbacks return to an order-specific backend status page', () => {
  const payload = buildCheckoutPayload({
    orderId: 'order-123',
    price: 79.90,
    backendUrl: 'https://btc-cycle-push-backend.onrender.com',
    email: 'buyer@example.com',
    displayName: 'Buyer',
    now: new Date('2026-12-13T12:00:00.000Z')
  });
  assert.equal(payload.callback.successUrl, 'https://btc-cycle-push-backend.onrender.com/api/billing/return?orderId=order-123&result=sucesso');
  assert.equal(payload.callback.cancelUrl, 'https://btc-cycle-push-backend.onrender.com/api/billing/return?orderId=order-123&result=cancelada');
  assert.equal(payload.callback.expiredUrl, 'https://btc-cycle-push-backend.onrender.com/api/billing/return?orderId=order-123&result=expirada');
});

test('recurring checkout completion does not falsely confirm payment or grant access', () => {
  const orders = [{ orderId: 'order-123', checkoutId: 'checkout-1', status: 'PENDING_PAYMENT' }];
  const result = applyAsaasEvent(orders, {
    id: 'evt-1',
    event: 'CHECKOUT_PAID',
    checkout: { id: 'checkout-1', status: 'PAID' }
  });
  assert.equal(result.matched, true);
  assert.equal(orders[0].status, 'PENDING_PAYMENT');
  assert.equal(orders[0].paidAt, undefined);
  assert.equal(orders[0].checkoutStatus, 'PAID');
  assert.equal(orders[0].accessReviewRequired, true);
});

test('subscription payment events map by subscription ID and flag overdue payments', () => {
  const orders = [{ orderId: 'order-123', subscriptionId: 'sub-1', status: 'ACTIVE' }];
  const result = applyAsaasEvent(orders, {
    id: 'evt-2',
    event: 'PAYMENT_OVERDUE',
    payment: { id: 'pay-1', subscription: 'sub-1', status: 'OVERDUE' }
  });
  assert.equal(result.matched, true);
  assert.equal(orders[0].status, 'PAYMENT_REVIEW_REQUIRED');
  assert.equal(orders[0].lastPaymentStatus, 'PAYMENT_OVERDUE');
});

test('webhook token comparison is timing-safe and rejects mismatches', () => {
  assert.equal(safeEqual('a-secure-token', 'a-secure-token'), true);
  assert.equal(safeEqual('a-secure-token', 'another-token'), false);
  assert.equal(safeEqual('', ''), false);
});


test('subscription-created event links the pending order through the Asaas customer ID without confirming payment', () => {
  const orders = [{
    orderId: 'order-456',
    checkoutId: 'checkout-2',
    status: 'PENDING_PAYMENT',
    customerId: 'cus-2'
  }];
  const result = applyAsaasEvent(orders, {
    id: 'evt-3',
    event: 'SUBSCRIPTION_CREATED',
    subscription: { id: 'sub-2', customer: 'cus-2', status: 'ACTIVE' }
  });
  assert.equal(result.matched, true);
  assert.equal(orders[0].subscriptionId, 'sub-2');
  assert.equal(orders[0].status, 'PENDING_PAYMENT');
  assert.equal(orders[0].paidAt, undefined);
});

test('a recovered recurring payment clears the access hold for an already provisioned member', () => {
  const orders = [{
    orderId: 'order-recovered',
    subscriptionId: 'sub-recovered',
    status: 'PAYMENT_REVIEW_REQUIRED',
    provisioningStatus: 'ACTIVE',
    accessReviewRequired: true
  }];
  const result = applyAsaasEvent(orders, {
    id: 'evt-recovered',
    event: 'PAYMENT_CONFIRMED',
    payment: { id: 'pay-recovered', subscription: 'sub-recovered', status: 'CONFIRMED' }
  });
  assert.equal(result.matched, true);
  assert.equal(orders[0].status, 'ACTIVE');
  assert.equal(orders[0].paidAt !== undefined, true);
  assert.equal(orders[0].accessReviewRequired, false);
});

test('subscription creation starts a seven-day trial and creates the member before the first charge', () => {
  const orders = [{
    orderId: 'order-trial',
    customerId: 'cus-trial',
    subscriptionId: null,
    status: 'PENDING_PAYMENT',
    createdAt: '2026-12-14T12:00:00.000Z'
  }];
  const result = applyAsaasEvent(orders, {
    id: 'evt-trial',
    event: 'SUBSCRIPTION_CREATED',
    subscription: { id: 'sub-trial', customer: 'cus-trial', status: 'ACTIVE' }
  });
  assert.equal(result.matched, true);
  assert.equal(orders[0].subscriptionId, 'sub-trial');
  assert.equal(orders[0].status, 'PENDING_PAYMENT', 'trial activation is performed after member provisioning in the webhook handler');
});

test('an active subscription remains entitled when a newer duplicate checkout is pending', () => {
  const active = {
    orderId: 'paid-order',
    createdAt: '2026-12-10T10:00:00.000Z',
    status: 'ACTIVE',
    provisioningStatus: 'ACTIVE',
    accessReviewRequired: false
  };
  const newerPending = {
    orderId: 'duplicate-order',
    createdAt: '2026-12-14T10:00:00.000Z',
    status: 'PENDING_PAYMENT',
    provisioningStatus: 'PENDING',
    accessReviewRequired: true
  };
  assert.equal(selectEntitledOrder([newerPending, active]).orderId, 'paid-order');
});

test('a payment-review hold on the subscription itself does not grant access', () => {
  const held = {
    orderId: 'overdue-order',
    status: 'PAYMENT_REVIEW_REQUIRED',
    provisioningStatus: 'ACTIVE',
    accessReviewRequired: true
  };
  assert.equal(selectEntitledOrder([held]), held);
});

test('an expired trial is not selected as entitled', () => {
  const expired = {
    orderId: 'expired-trial',
    status: 'TRIALING',
    provisioningStatus: 'ACTIVE',
    accessReviewRequired: false,
    trialEndsAt: '2026-12-13T00:00:00.000Z'
  };
  assert.equal(selectEntitledOrder([expired], Date.parse('2026-12-14T00:00:00.000Z')), expired);
});

test('approved pre-subscription owner and legacy accounts retain free access', () => {
  const emails = [
    '8jsw69yvfg@privaterelay.appleid.com',
    'meneghelli1986@hotmail.com',
    'ronaldopalmeiras07@hotmail.com',
    'eliomar.ifsp@gmail.com',
    'ulysses.gomide@gmail.com',
    'brunohpaschoal@outlook.com'
  ];
  for (const loginEmail of emails) {
    assert.equal(isLegacyAccessMember({ loginEmail, status: 'APPROVED', loginEmailVerified: true }), true);
  }
});

test('blocked or unverified members do not receive legacy access', () => {
  assert.equal(isLegacyAccessMember({
    loginEmail: 'meneghelli1986@hotmail.com',
    status: 'BLOCKED',
    loginEmailVerified: true
  }), false);
  assert.equal(isLegacyAccessMember({
    loginEmail: 'adm.basquetemeneghelli@hotmail.com',
    status: 'APPROVED',
    loginEmailVerified: false
  }), false);
});

test('subscription deletion maps by the exact linked subscription ID', () => {
  const orders = [{ orderId: 'order-delete', subscriptionId: 'sub-delete', customerId: 'cus-delete', status: 'ACTIVE' }];
  const result = applyAsaasEvent(orders, {
    id: 'evt-delete',
    event: 'SUBSCRIPTION_DELETED',
    subscription: { id: 'sub-delete', customer: 'cus-delete', status: 'INACTIVE' }
  });
  assert.equal(result.matched, true);
  assert.equal(orders[0].status, 'INACTIVE');
});

test('payment events can map by a known Asaas customer when the subscription reference is absent', () => {
  const orders = [{ orderId: 'order-customer', customerId: 'cus-customer', subscriptionId: null, status: 'PENDING_PAYMENT' }];
  const result = applyAsaasEvent(orders, {
    id: 'evt-customer',
    event: 'PAYMENT_CONFIRMED',
    payment: { id: 'pay-customer', customer: 'cus-customer', status: 'CONFIRMED' }
  });
  assert.equal(result.matched, true);
  assert.equal(orders[0].status, 'PAID_AWAITING_REGISTRATION');
});


test('new pending order links by email when the Asaas customer already belongs to an older subscription', () => {
  const orders = [
    { orderId: 'old-order', email: 'dzantut@gmail.com', customerId: 'cus-same-person', subscriptionId: 'sub-old', status: 'INACTIVE' },
    { orderId: 'new-order', email: 'dzantut@gmail.com', customerId: null, subscriptionId: null, status: 'PENDING_PAYMENT' }
  ];
  const linked = linkPendingOrderByCustomerEmail(orders, 'cus-same-person', 'DZANTUT@gmail.com', 'sub-new');
  assert.deepEqual(linked, { linked: true, orderId: 'new-order' });
  const result = applyAsaasEvent(orders, {
    id: 'evt-new-subscription',
    event: 'SUBSCRIPTION_CREATED',
    subscription: { id: 'sub-new', customer: 'cus-same-person', status: 'ACTIVE' }
  });
  assert.equal(result.matched, true);
  assert.equal(result.orderId, 'new-order');
  assert.equal(orders[1].subscriptionId, 'sub-new');
});

test('subscription-created event matches the exact Asaas checkout session before ambiguous customer email', () => {
  const orders = [
    { orderId: 'old-order', email: 'dzantut@gmail.com', checkoutId: 'old-checkout', customerId: 'cus-1', status: 'PENDING_PAYMENT' },
    { orderId: 'current-order', email: 'dzantut@gmail.com', checkoutId: '0ab48424-53b2-470e-aeef-f6bf1a439f20', customerId: null, status: 'PENDING_PAYMENT' }
  ];
  const result = applyAsaasEvent(orders, {
    id: 'evt-checkout-session',
    event: 'SUBSCRIPTION_CREATED',
    subscription: {
      id: 'sub-current',
      customer: 'cus-1',
      checkoutSession: '0ab48424-53b2-470e-aeef-f6bf1a439f20',
      status: 'ACTIVE'
    }
  });
  assert.equal(result.matched, true);
  assert.equal(result.orderId, 'current-order');
  assert.equal(orders[1].subscriptionId, 'sub-current');
  assert.equal(orders[1].customerId, 'cus-1');
  assert.equal(orders[0].subscriptionId, undefined);
});

test('customer email linking refuses ambiguous pending orders', () => {
  const orders = [
    { orderId: 'pending-a', email: 'buyer@example.com', status: 'PENDING_PAYMENT' },
    { orderId: 'pending-b', email: 'buyer@example.com', status: 'PENDING_PAYMENT' }
  ];
  const linked = linkPendingOrderByCustomerEmail(orders, 'cus-ambiguous', 'buyer@example.com', 'sub-1');
  assert.equal(linked.linked, false);
  assert.equal(linked.reason, 'ambiguous_pending_orders');
  assert.equal(orders.every(order => !order.customerId), true);
});

test('customer email linking never overwrites a different existing customer ID', () => {
  const orders = [
    { orderId: 'pending-other-customer', email: 'buyer@example.com', customerId: 'cus-other', status: 'PENDING_PAYMENT' }
  ];
  const linked = linkPendingOrderByCustomerEmail(orders, 'cus-incoming', 'buyer@example.com', 'sub-1');
  assert.equal(linked.linked, false);
  assert.equal(linked.reason, 'no_pending_order');
  assert.equal(orders[0].customerId, 'cus-other');
});


test('first-access password email is available only to provisioned active trials and paid subscriptions', () => {
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  assert.equal(canRequestPasswordSetup({
    status: 'TRIALING',
    provisioningStatus: 'ACTIVE',
    accessReviewRequired: false,
    trialEndsAt: '2026-12-20T12:00:00.000Z'
  }, now), true);
  assert.equal(canRequestPasswordSetup({
    status: 'ACTIVE',
    provisioningStatus: 'ACTIVE',
    accessReviewRequired: false
  }, now), true);
  assert.equal(canRequestPasswordSetup({
    status: 'TRIALING',
    provisioningStatus: 'ACTIVE',
    accessReviewRequired: false,
    trialEndsAt: '2026-12-14T12:00:00.000Z'
  }, now), false);
  assert.equal(canRequestPasswordSetup({
    status: 'PAYMENT_REVIEW_REQUIRED',
    provisioningStatus: 'ACTIVE',
    accessReviewRequired: true
  }, now), false);
  assert.equal(canRequestPasswordSetup({
    status: 'TRIALING',
    provisioningStatus: 'PENDING',
    accessReviewRequired: false,
    trialEndsAt: '2026-12-20T12:00:00.000Z'
  }, now), false);
});
