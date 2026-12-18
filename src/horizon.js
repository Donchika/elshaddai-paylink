'use strict';

const { amountsEqual, assertPublicAccountId } = require('./stellar');

/**
 * Read-only Horizon verification.
 *
 * Horizon is Stellar's HTTP API for ledger data. This module only
 * performs GET requests — it cannot move funds, sign, or submit.
 * Default network is TESTNET; mainnet is opt-in via configuration
 * and still read-only.
 */
const HORIZON_TESTNET = 'https://horizon-testnet.stellar.org';
const HORIZON_MAINNET = 'https://horizon.stellar.org';

/**
 * Pure matcher: does this Horizon payment operation (+ its transaction,
 * for the memo) satisfy this payment request?
 * Returns { matched, reasons[] } so the UI can explain a near-miss
 * (wrong amount, missing memo) instead of a bare "not paid".
 */
function evaluatePayment(request, operation, transaction) {
  const reasons = [];
  if (!operation || operation.type !== 'payment') {
    return { matched: false, reasons: ['operation is not a payment'] };
  }
  if (operation.to !== request.destination) reasons.push('destination does not match');
  if (operation.transaction_successful === false) reasons.push('transaction was not successful');

  const opAsset = operation.asset_type === 'native'
    ? { code: 'XLM', issuer: null }
    : { code: operation.asset_code, issuer: operation.asset_issuer };
  if (opAsset.code !== request.asset.code || (opAsset.issuer || null) !== (request.asset.issuer || null)) {
    reasons.push(`asset ${opAsset.code} does not match requested ${request.asset.code}`);
  }

  try {
    if (!amountsEqual(operation.amount, request.amount)) {
      reasons.push(`amount ${operation.amount} does not match requested ${request.amount}`);
    }
  } catch {
    reasons.push('operation amount is not a valid decimal');
  }

  if (request.memo) {
    if (!transaction) {
      reasons.push('transaction not loaded, memo cannot be checked');
    } else if (transaction.memo_type !== 'text' || transaction.memo !== request.memo) {
      reasons.push('memo does not match the request reference');
    }
  }

  return { matched: reasons.length === 0, reasons };
}

class HorizonVerifier {
  /**
   * @param {object} opts
   * @param {string} [opts.baseUrl] Horizon base URL (testnet default).
   * @param {Function} [opts.fetchFn] Injectable fetch for tests.
   */
  constructor({ baseUrl = HORIZON_TESTNET, fetchFn = globalThis.fetch } = {}) {
    if (typeof fetchFn !== 'function') throw new Error('A fetch implementation is required (Node 18+).');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetchFn = fetchFn;
  }

  async #getJson(url) {
    const response = await this.fetchFn(url, { headers: { Accept: 'application/json' } });
    if (response.status === 404) return null; // e.g. unfunded testnet account
    if (!response.ok) throw new Error(`Horizon request failed: HTTP ${response.status} for ${url}`);
    return response.json();
  }

  /** Read-only: does this account exist (funded) on the network? */
  async accountExists(accountId) {
    assertPublicAccountId(accountId);
    const account = await this.#getJson(`${this.baseUrl}/accounts/${accountId}`);
    return account !== null;
  }

  /**
   * Check whether a payment request has been paid on-chain.
   * Scans the destination account's recent payment operations, and for
   * plausible candidates loads the transaction to check the memo.
   *
   * Returns one of:
   *  { status: 'paid', txHash, ledger, paidAt, from, amount, asset }
   *  { status: 'pending', checkedOperations, nearMisses: [...] }
   *  { status: 'account-not-found', ... }  (unfunded testnet account)
   */
  async verifyPaymentRequest(request, { limit = 50 } = {}) {
    assertPublicAccountId(request.destination);
    const url = `${this.baseUrl}/accounts/${request.destination}/payments?order=desc&limit=${limit}`;
    const page = await this.#getJson(url);
    if (page === null) {
      return {
        status: 'account-not-found',
        checkedOperations: 0,
        nearMisses: [],
        hint: 'Destination account is not funded on this network yet. On testnet, fund it with Friendbot first.',
      };
    }

    const operations = page?._embedded?.records ?? [];
    const nearMisses = [];

    for (const operation of operations) {
      if (operation.type !== 'payment' || operation.to !== request.destination) continue;
      // Cheap pre-check before fetching the transaction for the memo.
      const preCheck = evaluatePayment(request, operation, { memo_type: 'text', memo: request.memo });
      const onlyMemoMayDiffer = preCheck.reasons.every((r) => r.startsWith('memo'));
      if (!preCheck.matched && !onlyMemoMayDiffer) {
        nearMisses.push({ txHash: operation.transaction_hash, reasons: preCheck.reasons });
        continue;
      }
      const txUrl = operation._links?.transaction?.href
        || `${this.baseUrl}/transactions/${operation.transaction_hash}`;
      const transaction = await this.#getJson(txUrl);
      const result = evaluatePayment(request, operation, transaction);
      if (result.matched) {
        return {
          status: 'paid',
          txHash: operation.transaction_hash,
          ledger: transaction?.ledger ?? null,
          paidAt: operation.created_at ?? transaction?.created_at ?? null,
          from: operation.from,
          amount: operation.amount,
          asset: request.asset,
          memo: request.memo,
          explorerHint: `Look up tx ${operation.transaction_hash} on a Stellar explorer for this network.`,
        };
      }
      nearMisses.push({ txHash: operation.transaction_hash, reasons: result.reasons });
    }

    return { status: 'pending', checkedOperations: operations.length, nearMisses };
  }
}

module.exports = { HORIZON_MAINNET, HORIZON_TESTNET, HorizonVerifier, evaluatePayment };
