# Elshaddai PayLink — Stellar payment-request links

Payment-request links for a school or creator, settled on Stellar.
Create a request (title, amount, public Stellar address), share the payer
page or SEP-7 link, and the app verifies payment read-only through
Horizon and marks the request paid — with the transaction hash as a
public receipt.

**No custody, no secret keys.** The app only accepts public account IDs
(`G...`) and explicitly rejects secret seeds (`S...`). Payers sign in
their own wallet. Verification is GET-only against Horizon; this code
cannot move funds.

Built as a local starter for **Stellar Hacks: Full Orbit**
(https://www.risein.com/programs/stellar-hacks-full-orbit).


## Requirements

- Node.js 18 or newer. **No dependencies** — nothing to install.

## Run the tests

```bash
npm test
```

11 tests: StrKey checksum validation, secret-seed rejection, amount
handling, SEP-7 URI build/parse, memo limits, payment matching
(including near-miss explanations), mocked Horizon verification, and the
HTTP API.

## Run the demo

```bash
npm start
# Elshaddai PayLink demo: http://localhost:3000
```

Options:

```bash
PORT=4000 npm start                                     # different port
HORIZON_URL=https://horizon.stellar.org npm start       # mainnet, still read-only
```

Default Horizon is **testnet** (`https://horizon-testnet.stellar.org`).

## Try it with curl

The address below is a checksum-valid placeholder (the all-zero account);
replace it with a real public `G...` address to verify real payments.

```bash
# Create a payment request
curl -X POST localhost:3000/api/requests \
  -H 'Content-Type: application/json' \
  -d '{"title":"Elshaddai Academy — Term 2 fees","category":"school-fees",
       "destination":"GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
       "amount":"25"}'
```

Response includes a `sep7Uri` like
`web+stellar:pay?destination=G...&amount=25&memo=PAY-...&memo_type=MEMO_TEXT&msg=...`
that a SEP-7-compatible wallet opens pre-filled, and a `sharePath`
(`/pay/<id>`) payer page showing address + memo for manual payment.

```bash
curl localhost:3000/api/requests                 # list requests
curl localhost:3000/api/requests/<id>            # one request
curl -X POST localhost:3000/api/requests/<id>/verify   # Horizon check
```

`/verify` returns `paid` (with tx hash + ledger), `pending` (with
near-miss reasons such as wrong amount/memo), or `account-not-found`
(destination not funded on that network — on testnet, fund it with
Friendbot first).

Issued assets are supported too:

```json
{"title":"Book sale","category":"book-sale","destination":"G...","amount":"10",
 "asset":{"code":"USDC","issuer":"G..."}}
```

## How it works

1. **Request** (`src/payment-request.js`) — validates destination,
   amount (string math, max 7 decimal places — floats never touch
   money), asset, and category; generates a short reference memo.
   Student/customer names never go on-chain; memos are codes only.
2. **SEP-7 link** (`src/stellar.js`) — builds/parses
   `web+stellar:pay?...` URIs; validates public addresses including the
   StrKey CRC16 checksum; enforces the 28-byte `MEMO_TEXT` limit.
3. **Verification** (`src/horizon.js`) — read-only Horizon GETs: scans
   the destination account's recent payments, matches
   destination/amount/asset, then loads the transaction to check the
   memo. Explains near-misses instead of silently failing.
4. **Demo server** (`src/server.js`) — Node `http` only: create/list
   API, payer page, verify endpoint.

## Project layout

```
README.md                this file
package.json             scripts only — zero dependencies
src/stellar.js           StrKey, amounts, SEP-7
src/payment-request.js   request model + in-memory store
src/horizon.js           read-only Horizon verification
src/server.js            demo HTTP server
test/paylink.test.js     node:test suite
```

## Status / not yet done

Working local demo, 11/11 tests. In-memory store, no QR/database yet.
Testnet proof transaction: to be added after owner testnet payment.
No custody and no secret keys are stored.
