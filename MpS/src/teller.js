'use strict';
// Counts bytes sent to viewers. Lives in memory; Apps Script keeps the monthly total
// by reading /status (boot id + bytes since start).
const crypto = require('crypto');

const teller = {
  boot: crypto.randomBytes(6).toString('hex'),
  sinds: new Date().toISOString(),
  uit: 0,
  in: 0,
  perToken: new Map(), // signature -> bytes
};

function telUit(n, tokenSleutel) {
  teller.uit += n;
  if (tokenSleutel) teller.perToken.set(tokenSleutel, (teller.perToken.get(tokenSleutel) || 0) + n);
}
function telIn(n) { teller.in += n; }
function vanToken(tokenSleutel) { return teller.perToken.get(tokenSleutel) || 0; }

module.exports = { teller, telUit, telIn, vanToken };
