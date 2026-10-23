// SIMULATED payment provider. It behaves like a real mobile money service (request, wait for the
// customer's PIN, then success, failure or timeout) but moves no real money.
// To go live, replace charge() and refund() with calls to a real provider. Nothing else changes.
const crypto = require('crypto');

// Zambian mobile numbers: the first three digits show the network.
const PREFIXES = { mtn: ['096', '076'], airtel: ['097', '077'], zamtel: ['095', '075'] };

// Accepts 0961234567, +260961234567 and 260 96 123 4567. Returns 0961234567, or null if invalid.
function normalizeMsisdn(raw) {
  let d = String(raw || '').replace(/[\s()-]/g, '');
  if (d.startsWith('+260')) d = '0' + d.slice(4);
  else if (d.startsWith('260') && d.length === 12) d = '0' + d.slice(3);
  return /^0\d{9}$/.test(d) ? d : null;
}

const prefixMatches = (method, msisdn) => (PREFIXES[method] || []).includes(msisdn.slice(0, 3));
const maskMsisdn = (m) => (m ? m.slice(0, 3) + '****' + m.slice(-3) : null);
const newRef = (tag) => `SIM-${tag}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;

// Demonstration numbers (any other number succeeds):
//   ends in 0000 -> insufficient funds
//   ends in 1111 -> wrong PIN
//   ends in 9999 -> customer did not respond (timeout)
async function charge({ method, msisdn }) {
  const providerRef = newRef(method.toUpperCase());
  const tail = msisdn.slice(-4);
  if (tail === '0000') return { status: 'failed', providerRef, reason: 'Insufficient funds in the mobile money wallet.' };
  if (tail === '1111') return { status: 'failed', providerRef, reason: 'Wrong PIN entered. The payment was declined.' };
  if (tail === '9999') return { status: 'timed_out', providerRef, reason: 'No response from your phone. The payment request expired.' };
  return { status: 'paid', providerRef };
}

async function refund({ method, paymentRef, amount }) {
  if (method === 'card') return require('./stripe').refund({ paymentIntent: paymentRef, amount }); // a real refund through Stripe
  return { status: 'refunded', refundRef: newRef('RF'), amount };
}

module.exports = { PREFIXES, normalizeMsisdn, prefixMatches, maskMsisdn, charge, refund };
