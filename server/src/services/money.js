// Money is calculated in whole ngwee (cents) so that K0.10 + K0.20 is exactly K0.30.
const toCents = (n) => Math.round(Number(n) * 100);
const fromCents = (c) => c / 100;
const refundCents = (totalCents, percent) => Math.round((totalCents * percent) / 100);

module.exports = { toCents, fromCents, refundCents };
