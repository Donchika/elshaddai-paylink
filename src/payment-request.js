'use strict';

const crypto = require('node:crypto');
const {
  assertPublicAccountId,
  buildSep7PayUri,
  normalizeAmount,
  normalizeAsset,
  normalizeMemo,
} = require('./stellar');

const CATEGORIES = ['school-fees', 'book-sale', 'creator-tip', 'service', 'other'];

/**
 * A payment request: "pay this public Stellar account this amount,
 * with this memo, for this purpose". The app never custodies funds
 * and never sees a secret key — the payer signs in their own wallet.
 *
 * Privacy rule: keep student/customer names OFF-chain. The memo is a
 * short reference code (e.g. "ELSH-2026-001"), not a person's name,
 * because memos are public on the ledger forever.
 */
function createPaymentRequest(input = {}, { now = () => new Date(), id = () => crypto.randomUUID() } = {}) {
  const destination = assertPublicAccountId(input.destination);
  const amount = normalizeAmount(input.amount);
  const asset = normalizeAsset(input.asset);
  const category = input.category || 'other';
  if (!CATEGORIES.includes(category)) {
    throw new Error(`category must be one of: ${CATEGORIES.join(', ')}.`);
  }
  const title = String(input.title || '').trim();
  if (!title) throw new Error('title is required, e.g. "Elshaddai Academy — Term 2 fees".');
  if (title.length > 120) throw new Error('title must be at most 120 characters.');

  // Default memo: a short reference derived from the request id so the
  // incoming payment can be matched automatically during verification.
  const requestId = id();
  const memo = normalizeMemo(input.memo) || `PAY-${requestId.replace(/-/g, '').slice(0, 12).toUpperCase()}`;

  let dueDate = null;
  if (input.dueDate) {
    const parsed = new Date(input.dueDate);
    if (Number.isNaN(parsed.getTime())) throw new Error('dueDate must be a valid date.');
    dueDate = parsed.toISOString();
  }

  const createdAt = now().toISOString();
  const sep7Uri = buildSep7PayUri({
    destination,
    amount,
    asset,
    memo,
    message: title,
    originDomain: input.originDomain,
  });

  return {
    id: requestId,
    title,
    category,
    destination,
    amount,
    asset,
    memo,
    dueDate,
    status: 'pending', // pending -> paid (verified on-chain) | expired
    createdAt,
    sep7Uri,
    // A shareable link for the demo server; the SEP-7 URI is what a
    // wallet opens. Replace the base URL once deployed.
    sharePath: `/pay/${requestId}`,
    verification: null,
  };
}

/** In-memory store for the local prototype (swap for a DB when deployed). */
class PaymentRequestStore {
  constructor() {
    this.byId = new Map();
  }

  create(input, options) {
    const request = createPaymentRequest(input, options);
    this.byId.set(request.id, request);
    return request;
  }

  get(id) {
    return this.byId.get(id) || null;
  }

  list() {
    return [...this.byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  markPaid(id, verification) {
    const request = this.get(id);
    if (!request) throw new Error(`No payment request with id ${id}.`);
    request.status = 'paid';
    request.verification = verification;
    return request;
  }
}

module.exports = { CATEGORIES, PaymentRequestStore, createPaymentRequest };
