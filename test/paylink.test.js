'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  amountsEqual,
  buildSep7PayUri,
  isValidPublicAccountId,
  normalizeAmount,
  parseSep7PayUri,
} = require('../src/stellar');
const { createPaymentRequest, PaymentRequestStore } = require('../src/payment-request');
const { HorizonVerifier, evaluatePayment } = require('../src/horizon');
const { createServer } = require('../src/server');

// StrKey for version byte 48 + 32 zero bytes (checksum verified independently).
const ZERO_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
// A second valid fixture: same payload with last key byte = 1, checksum recomputed.
const OTHER_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAC6PV';

test('public account ID validation checks format and checksum', () => {
  assert.equal(isValidPublicAccountId(ZERO_ACCOUNT), true);
  assert.equal(isValidPublicAccountId(OTHER_ACCOUNT), true);
  assert.equal(isValidPublicAccountId(ZERO_ACCOUNT.slice(0, -1) + 'A'), false, 'bad checksum');
  assert.equal(isValidPublicAccountId('GABC'), false, 'too short');
  assert.equal(isValidPublicAccountId('S' + ZERO_ACCOUNT.slice(1)), false, 'secret seed shape');
  assert.equal(isValidPublicAccountId(null), false);
});

test('secret seeds are rejected with a clear safety message', () => {
  assert.throws(
    () => createPaymentRequest({ title: 'Fees', destination: 'S' + ZERO_ACCOUNT.slice(1), amount: '10' }),
    /secret seed/
  );
});

test('amount normalization uses string math and 7dp limit', () => {
  assert.equal(normalizeAmount('025.5000'), '25.5');
  assert.equal(normalizeAmount('0.0000001'), '0.0000001');
  assert.equal(amountsEqual('25.5000000', '25.5'), true);
  assert.throws(() => normalizeAmount('0'), /greater than zero/);
  assert.throws(() => normalizeAmount('-5'), /positive decimal/);
  assert.throws(() => normalizeAmount('1.00000001'), /7 decimal places/);
  assert.throws(() => normalizeAmount('1e3'), /positive decimal/);
});

test('SEP-7 pay URI builds and parses back (native XLM)', () => {
  const uri = buildSep7PayUri({
    destination: ZERO_ACCOUNT,
    amount: '25.50',
    memo: 'ELSH-2026-001',
    message: 'Elshaddai Academy — Term 2 fees',
  });
  assert.ok(uri.startsWith('web+stellar:pay?'));
  const parsed = parseSep7PayUri(uri);
  assert.equal(parsed.destination, ZERO_ACCOUNT);
  assert.equal(parsed.amount, '25.5');
  assert.deepEqual(parsed.asset, { code: 'XLM', issuer: null, native: true });
  assert.equal(parsed.memo, 'ELSH-2026-001');
  assert.equal(parsed.memoType, 'MEMO_TEXT');
});

test('SEP-7 pay URI carries issued-asset code and issuer', () => {
  const uri = buildSep7PayUri({
    destination: ZERO_ACCOUNT,
    amount: '10',
    asset: { code: 'USDC', issuer: OTHER_ACCOUNT },
  });
  const parsed = parseSep7PayUri(uri);
  assert.deepEqual(parsed.asset, { code: 'USDC', issuer: OTHER_ACCOUNT, native: false });
  assert.throws(
    () => buildSep7PayUri({ destination: ZERO_ACCOUNT, asset: { code: 'USDC' } }),
    /asset issuer/
  );
});

test('memo longer than 28 bytes is rejected (privacy + protocol limit)', () => {
  assert.throws(
    () => buildSep7PayUri({ destination: ZERO_ACCOUNT, memo: 'x'.repeat(29) }),
    /28 bytes/
  );
});

test('payment request gets a reference memo and SEP-7 link', () => {
  const request = createPaymentRequest(
    { title: 'Book sale', category: 'book-sale', destination: ZERO_ACCOUNT, amount: '5' },
    { id: () => '12345678-1234-1234-1234-123456789abc', now: () => new Date('2026-12-16T00:00:00Z') }
  );
  assert.equal(request.status, 'pending');
  assert.equal(request.memo, 'PAY-123456781234');
  assert.ok(request.sep7Uri.includes('memo=PAY-123456781234'));
  assert.equal(request.sharePath, '/pay/12345678-1234-1234-1234-123456789abc');
});

function paidFixtures(request) {
  const operation = {
    type: 'payment',
    to: request.destination,
    from: OTHER_ACCOUNT,
    amount: '25.5000000',
    asset_type: 'native',
    transaction_hash: 'abc123',
    transaction_successful: true,
    created_at: '2026-12-20T10:00:00Z',
    _links: { transaction: { href: 'https://horizon-testnet.stellar.org/transactions/abc123' } },
  };
  const transaction = { hash: 'abc123', ledger: 12345, memo_type: 'text', memo: request.memo, successful: true };
  return { operation, transaction };
}

test('evaluatePayment matches exact payment and explains near-misses', () => {
  const request = createPaymentRequest({ title: 'Fees', destination: ZERO_ACCOUNT, amount: '25.5' });
  const { operation, transaction } = paidFixtures(request);
  assert.deepEqual(evaluatePayment(request, operation, transaction), { matched: true, reasons: [] });

  const wrongMemo = evaluatePayment(request, operation, { ...transaction, memo: 'OTHER' });
  assert.equal(wrongMemo.matched, false);
  assert.match(wrongMemo.reasons.join(' '), /memo/);

  const wrongAmount = evaluatePayment(request, { ...operation, amount: '20.0000000' }, transaction);
  assert.equal(wrongAmount.matched, false);
  assert.match(wrongAmount.reasons.join(' '), /amount/);
});

test('HorizonVerifier finds a paid request via mocked read-only fetch', async () => {
  const request = createPaymentRequest({ title: 'Fees', destination: ZERO_ACCOUNT, amount: '25.5' });
  const { operation, transaction } = paidFixtures(request);
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    if (url.includes('/payments')) {
      return { ok: true, status: 200, json: async () => ({ _embedded: { records: [operation] } }) };
    }
    return { ok: true, status: 200, json: async () => transaction };
  };
  const verifier = new HorizonVerifier({ fetchFn });
  const result = await verifier.verifyPaymentRequest(request);
  assert.equal(result.status, 'paid');
  assert.equal(result.txHash, 'abc123');
  assert.equal(result.ledger, 12345);
  assert.ok(calls[0].startsWith('https://horizon-testnet.stellar.org/accounts/'));
});

test('HorizonVerifier reports pending and unfunded accounts distinctly', async () => {
  const request = createPaymentRequest({ title: 'Fees', destination: ZERO_ACCOUNT, amount: '25.5' });

  const emptyVerifier = new HorizonVerifier({
    fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ _embedded: { records: [] } }) }),
  });
  assert.equal((await emptyVerifier.verifyPaymentRequest(request)).status, 'pending');

  const unfundedVerifier = new HorizonVerifier({
    fetchFn: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  });
  const unfunded = await unfundedVerifier.verifyPaymentRequest(request);
  assert.equal(unfunded.status, 'account-not-found');
  assert.match(unfunded.hint, /Friendbot/);
});

test('HTTP API creates, lists, and serves a payer page', async () => {
  const store = new PaymentRequestStore();
  const server = createServer({ store, verifier: new HorizonVerifier({ fetchFn: async () => { throw new Error('offline'); } }) });
  await new Promise((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const created = await fetch(`${base}/api/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Term 2 fees', category: 'school-fees', destination: ZERO_ACCOUNT, amount: '25' }),
    });
    assert.equal(created.status, 201);
    const request = await created.json();
    assert.ok(request.sep7Uri.startsWith('web+stellar:pay?'));

    const list = await (await fetch(`${base}/api/requests`)).json();
    assert.equal(list.length, 1);

    const payerPage = await (await fetch(`${base}/pay/${request.id}`)).text();
    assert.match(payerPage, /25 XLM/);
    assert.match(payerPage, /web\+stellar:pay/);

    const bad = await fetch(`${base}/api/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Bad', destination: 'not-an-address', amount: '1' }),
    });
    assert.equal(bad.status, 400);
  } finally {
    server.close();
  }
});
