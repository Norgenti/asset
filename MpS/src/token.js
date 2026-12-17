'use strict';
// Token = base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload, key))
// Same format as Utilities.base64EncodeWebSafe + computeHmacSha256Signature in Apps Script.
const crypto = require('crypto');

const b64u = buf => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const vanB64u = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function maak(payload, sleutel) {
  const p = b64u(Buffer.from(JSON.stringify(payload), 'utf8'));
  const h = b64u(crypto.createHmac('sha256', sleutel).update(p).digest());
  return p + '.' + h;
}

function lees(token, sleutel, nu = Date.now() / 1000) {
  if (typeof token !== 'string' || token.length > 2000) return null;
  const [p, h] = token.split('.');
  if (!p || !h) return null;
  const verwacht = crypto.createHmac('sha256', sleutel).update(p).digest();
  const gekregen = vanB64u(h.replace(/=+$/, ''));
  if (gekregen.length !== verwacht.length || !crypto.timingSafeEqual(gekregen, verwacht)) return null;
  let data;
  try { data = JSON.parse(vanB64u(p).toString('utf8')); } catch (_) { return null; }
  if (!data || typeof data !== 'object') return null;
  if (!data.x || data.x < nu) return null;
  return data;
}

module.exports = { maak, lees, b64u };
