'use strict';

/**
 * Local demo server (Node built-ins only, no dependencies).
 *
 *   npm start            -> http://localhost:3000
 *   PORT=4000 npm start
 *   HORIZON_URL=https://horizon.stellar.org npm start   (mainnet, read-only)
 *
 * Endpoints:
 *   GET  /                              demo page (create + list requests)
 *   POST /api/requests                  create a payment request
 *   GET  /api/requests                  list payment requests
 *   GET  /api/requests/:id              one payment request
 *   POST /api/requests/:id/verify       read-only Horizon check; marks paid
 *   GET  /pay/:id                       shareable payer page (SEP-7 link)
 */

const http = require('node:http');
const { PaymentRequestStore } = require('./payment-request');
const { HorizonVerifier, HORIZON_TESTNET } = require('./horizon');

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Request body must be valid JSON.'));
      }
    });
    req.on('error', reject);
  });
}

function demoPage(store, horizonUrl) {
  const rows = store.list().map((r) => `
    <li>
      <strong>${escapeHtml(r.title)}</strong> — ${escapeHtml(r.amount)} ${escapeHtml(r.asset.code)}
      · memo <code>${escapeHtml(r.memo)}</code> · status <strong>${escapeHtml(r.status)}</strong><br>
      <a href="${escapeHtml(r.sharePath)}">Payer page</a> ·
      <a href="${escapeHtml(r.sep7Uri)}">Open in Stellar wallet (SEP-7)</a>
    </li>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Elshaddai PayLink — Stellar payment requests (local demo)</title></head>
<body>
<h1>Elshaddai PayLink</h1>
<p>Payment-request links for a school or creator, settled on Stellar.
No custody, no secret keys: the payer signs in their own wallet,
and payment is verified read-only via Horizon (<code>${escapeHtml(horizonUrl)}</code>).</p>
<h2>Create a request</h2>
<form id="create">
  <label>Title <input name="title" value="Elshaddai Academy — Term 2 fees" size="40"></label><br>
  <label>Destination (public G... address) <input name="destination" size="60"
    placeholder="GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"></label><br>
  <label>Amount <input name="amount" value="25"></label>
  <label>Category
    <select name="category">
      <option value="school-fees">school-fees</option>
      <option value="book-sale">book-sale</option>
      <option value="creator-tip">creator-tip</option>
      <option value="service">service</option>
      <option value="other">other</option>
    </select></label><br>
  <button type="submit">Create payment request</button>
</form>
<pre id="result"></pre>
<h2>Requests</h2>
<ul>${rows || '<li>None yet.</li>'}</ul>
<script>
document.getElementById('create').addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  const res = await fetch('/api/requests', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  document.getElementById('result').textContent =
    JSON.stringify(await res.json(), null, 2);
});
</script>
</body></html>`;
}

function payerPage(request) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>${escapeHtml(request.title)}</title></head>
<body>
<h1>${escapeHtml(request.title)}</h1>
<p>Pay <strong>${escapeHtml(request.amount)} ${escapeHtml(request.asset.code)}</strong>
to <code>${escapeHtml(request.destination)}</code>
with memo <code>${escapeHtml(request.memo)}</code>.</p>
<p>Status: <strong>${escapeHtml(request.status)}</strong></p>
<p><a href="${escapeHtml(request.sep7Uri)}">Pay with a Stellar wallet (SEP-7)</a></p>
<p>No wallet handy? Send manually to the address above and include the memo
exactly — the memo is how the payment is matched to this request.</p>
</body></html>`;
}

function createServer({
  store = new PaymentRequestStore(),
  verifier = new HorizonVerifier({ baseUrl: process.env.HORIZON_URL || HORIZON_TESTNET }),
} = {}) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(demoPage(store, verifier.baseUrl));
      }
      if (req.method === 'POST' && url.pathname === '/api/requests') {
        const request = store.create(await readJsonBody(req));
        return sendJson(res, 201, request);
      }
      if (req.method === 'GET' && url.pathname === '/api/requests') {
        return sendJson(res, 200, store.list());
      }
      const apiMatch = url.pathname.match(/^\/api\/requests\/([^/]+)(\/verify)?$/);
      if (apiMatch) {
        const request = store.get(decodeURIComponent(apiMatch[1]));
        if (!request) return sendJson(res, 404, { error: 'Payment request not found.' });
        if (req.method === 'GET' && !apiMatch[2]) return sendJson(res, 200, request);
        if (req.method === 'POST' && apiMatch[2]) {
          const verification = await verifier.verifyPaymentRequest(request);
          if (verification.status === 'paid') store.markPaid(request.id, verification);
          return sendJson(res, 200, { request, verification });
        }
      }
      const payMatch = url.pathname.match(/^\/pay\/([^/]+)$/);
      if (req.method === 'GET' && payMatch) {
        const request = store.get(decodeURIComponent(payMatch[1]));
        if (!request) return sendJson(res, 404, { error: 'Payment request not found.' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(payerPage(request));
      }
      return sendJson(res, 404, { error: 'Not found.' });
    } catch (error) {
      return sendJson(res, 400, { error: error.message });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  createServer().listen(port, () => {
    console.log(`Elshaddai PayLink demo: http://localhost:${port}`);
    console.log(`Horizon (read-only): ${process.env.HORIZON_URL || HORIZON_TESTNET}`);
  });
}

module.exports = { createServer };
