'use strict';

/**
 * Stellar primitives implemented with Node built-ins only.
 *
 * Safety boundary: this module only accepts PUBLIC account IDs (G...).
 * Secret seeds (S...) are rejected explicitly and are never stored,
 * logged, or transmitted. Verification is read-only against Horizon.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ACCOUNT_ID_VERSION_BYTE = 48; // 6 << 3, StrKey version for account IDs
const MAX_MEMO_TEXT_BYTES = 28; // Stellar MEMO_TEXT limit
const MAX_SEP7_MSG_CHARS = 300; // SEP-7 `msg` limit

/** CRC16-XModem, as used by Stellar StrKey checksums. */
function crc16Xmodem(buffer) {
  let crc = 0x0000;
  for (const byte of buffer) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/** Decode unpadded RFC 4648 base32 (the encoding StrKey uses). */
function base32Decode(text) {
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of text) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error(`Invalid base32 character: ${char}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * Validate a Stellar public account ID, including its StrKey checksum.
 * Returns true/false; use assertPublicAccountId for a descriptive error.
 */
function isValidPublicAccountId(accountId) {
  if (typeof accountId !== 'string') return false;
  if (!/^G[A-Z2-7]{55}$/.test(accountId)) return false;
  try {
    const decoded = base32Decode(accountId);
    if (decoded.length !== 35) return false; // 1 version + 32 key + 2 checksum
    if (decoded[0] !== ACCOUNT_ID_VERSION_BYTE) return false;
    const payload = decoded.subarray(0, 33);
    const expected = crc16Xmodem(payload);
    const actual = decoded[33] | (decoded[34] << 8); // little-endian
    return expected === actual;
  } catch {
    return false;
  }
}

function assertPublicAccountId(accountId, field = 'destination') {
  if (typeof accountId === 'string' && accountId.startsWith('S')) {
    throw new Error(
      `${field} looks like a secret seed (S...). Never paste a secret key here — use the public account ID (G...) only.`
    );
  }
  if (!isValidPublicAccountId(accountId)) {
    throw new Error(`${field} must be a valid Stellar public account ID (56 characters, starting with G, valid checksum).`);
  }
  return accountId;
}

/**
 * Normalize a decimal amount string to Stellar precision (max 7 dp).
 * Uses string math only — floats must never touch money.
 */
function normalizeAmount(amount) {
  if (typeof amount === 'number') amount = String(amount);
  if (typeof amount !== 'string') throw new Error('amount must be a decimal string, e.g. "25.50".');
  const trimmed = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error('amount must be a positive decimal number, e.g. "25.50".');
  }
  const [wholeRaw, fractionRaw = ''] = trimmed.split('.');
  if (fractionRaw.length > 7) {
    throw new Error('amount supports at most 7 decimal places (Stellar stroop precision).');
  }
  const whole = wholeRaw.replace(/^0+(?=\d)/, '');
  const fraction = fractionRaw.replace(/0+$/, '');
  const normalized = fraction ? `${whole}.${fraction}` : whole;
  if (normalized === '0') throw new Error('amount must be greater than zero.');
  return normalized;
}

/** Compare two normalized decimal strings without floating point. */
function amountsEqual(a, b) {
  return normalizeAmount(a) === normalizeAmount(b);
}

/**
 * Asset descriptor: { code: 'XLM' } for native, or
 * { code: 'USDC', issuer: 'G...' } for an issued asset.
 */
function normalizeAsset(asset) {
  if (!asset || asset === 'XLM' || asset.code === 'XLM') {
    if (asset && typeof asset === 'object' && asset.issuer) {
      throw new Error('Native XLM must not have an issuer.');
    }
    return { code: 'XLM', issuer: null, native: true };
  }
  const code = String(asset.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{1,12}$/.test(code)) {
    throw new Error('asset code must be 1-12 alphanumeric characters.');
  }
  const issuer = assertPublicAccountId(asset.issuer, 'asset issuer');
  return { code, issuer, native: false };
}

function normalizeMemo(memo) {
  if (memo === undefined || memo === null || memo === '') return null;
  if (typeof memo !== 'string') throw new Error('memo must be a string.');
  const trimmed = memo.trim();
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_MEMO_TEXT_BYTES) {
    throw new Error(`memo must fit in ${MAX_MEMO_TEXT_BYTES} bytes (Stellar MEMO_TEXT limit). Keep personal details off-chain.`);
  }
  return trimmed || null;
}

/**
 * Build a SEP-7 `pay` URI that compatible Stellar wallets can open
 * pre-filled: web+stellar:pay?destination=...&amount=...&memo=...
 * Spec: https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0007.md
 */
function buildSep7PayUri({ destination, amount, asset, memo, message, originDomain } = {}) {
  assertPublicAccountId(destination);
  const normalizedAsset = normalizeAsset(asset);
  const params = new URLSearchParams();
  params.set('destination', destination);
  if (amount !== undefined && amount !== null && amount !== '') {
    params.set('amount', normalizeAmount(amount));
  }
  if (!normalizedAsset.native) {
    params.set('asset_code', normalizedAsset.code);
    params.set('asset_issuer', normalizedAsset.issuer);
  }
  const normalizedMemo = normalizeMemo(memo);
  if (normalizedMemo) {
    params.set('memo', normalizedMemo);
    params.set('memo_type', 'MEMO_TEXT');
  }
  if (message) {
    const msg = String(message).trim();
    if (msg.length > MAX_SEP7_MSG_CHARS) {
      throw new Error(`message must be at most ${MAX_SEP7_MSG_CHARS} characters (SEP-7 msg limit).`);
    }
    if (msg) params.set('msg', msg);
  }
  if (originDomain) {
    // Only set this once a real domain serves a stellar.toml with the
    // signing key; wallets use it to verify the request origin.
    params.set('origin_domain', String(originDomain).trim());
  }
  return `web+stellar:pay?${params.toString()}`;
}

/** Parse a SEP-7 pay URI back into fields (inverse of buildSep7PayUri). */
function parseSep7PayUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('web+stellar:pay?')) {
    throw new Error('URI must start with web+stellar:pay?');
  }
  const params = new URLSearchParams(uri.slice('web+stellar:pay?'.length));
  const destination = assertPublicAccountId(params.get('destination'));
  const assetCode = params.get('asset_code');
  const asset = assetCode
    ? normalizeAsset({ code: assetCode, issuer: params.get('asset_issuer') })
    : normalizeAsset('XLM');
  const amountParam = params.get('amount');
  return {
    destination,
    amount: amountParam ? normalizeAmount(amountParam) : null,
    asset,
    memo: normalizeMemo(params.get('memo')),
    memoType: params.get('memo_type'),
    message: params.get('msg'),
    originDomain: params.get('origin_domain'),
  };
}

module.exports = {
  MAX_MEMO_TEXT_BYTES,
  MAX_SEP7_MSG_CHARS,
  amountsEqual,
  assertPublicAccountId,
  buildSep7PayUri,
  crc16Xmodem,
  isValidPublicAccountId,
  normalizeAmount,
  normalizeAsset,
  normalizeMemo,
  parseSep7PayUri,
};
