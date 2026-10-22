// Pure logic tests: no database needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { toCents, fromCents, refundCents } = require('../src/services/money');
const pay = require('../src/services/payments');
const { checkSlot } = require('../src/services/schedule');

test('money is calculated without rounding errors', () => {
  assert.equal(toCents(0.1 + 0.2), 30);
  assert.equal(fromCents(toCents(19.99) * 3), 59.97);
});

test('refund amounts follow the percentage', () => {
  assert.equal(refundCents(10000, 100), 10000);
  assert.equal(refundCents(10000, 75), 7500);
  assert.equal(refundCents(10000, 50), 5000);
  assert.equal(refundCents(10000, 0), 0);
  assert.equal(refundCents(10050, 75), 7538); // K100.50 at 75% = K75.38 (rounded), K25.12 held
});

test('mobile numbers are normalised and checked against the network', () => {
  assert.equal(pay.normalizeMsisdn('0961234567'), '0961234567');
  assert.equal(pay.normalizeMsisdn('+260 96 123 4567'), '0961234567');
  assert.equal(pay.normalizeMsisdn('260961234567'), '0961234567');
  assert.equal(pay.normalizeMsisdn('12345'), null);
  assert.equal(pay.normalizeMsisdn('abc'), null);
  assert.equal(pay.normalizeMsisdn(''), null);
  assert.equal(pay.prefixMatches('mtn', '0961234567'), true);
  assert.equal(pay.prefixMatches('mtn', '0761234567'), true);
  assert.equal(pay.prefixMatches('mtn', '0971234567'), false);
  assert.equal(pay.prefixMatches('airtel', '0971234567'), true);
  assert.equal(pay.prefixMatches('zamtel', '0951234567'), true);
  assert.equal(pay.prefixMatches('zamtel', '0961234567'), false);
  assert.equal(pay.maskMsisdn('0961234567'), '096****567');
});

test('the payment simulator succeeds, fails or times out depending on the number', async () => {
  const ok = await pay.charge({ method: 'mtn', msisdn: '0961234567' });
  assert.equal(ok.status, 'paid');
  assert.match(ok.providerRef, /^SIM-MTN-[0-9A-F]{10}$/);
  assert.equal((await pay.charge({ method: 'mtn', msisdn: '0961230000' })).status, 'failed');
  assert.equal((await pay.charge({ method: 'airtel', msisdn: '0971231111' })).status, 'failed');
  assert.equal((await pay.charge({ method: 'zamtel', msisdn: '0951239999' })).status, 'timed_out');
  const a = await pay.charge({ method: 'mtn', msisdn: '0961234567' });
  const b = await pay.charge({ method: 'mtn', msisdn: '0961234567' });
  assert.notEqual(a.providerRef, b.providerRef);
  assert.equal((await pay.refund({ amount: 10 })).status, 'refunded');
});

test('time slots must be real: future, on the grid, inside opening hours, within a week', () => {
  const r = { opening_time: '08:00:00', closing_time: '21:00:00', slot_minutes: 30 };
  const now = new Date('2026-10-22T08:00:00Z'); // 10:00 in Lusaka
  const slot = (hhmmLusaka, plusDays = 1) => {
    const [h, m] = hhmmLusaka.split(':').map(Number);
    const d = new Date(Date.UTC(2026, 9, 22 + plusDays, h - 2, m, 0));
    return d.toISOString();
  };
  assert.doesNotThrow(() => checkSlot(r, slot('12:00'), now));
  assert.doesNotThrow(() => checkSlot(r, slot('08:00'), now));
  assert.doesNotThrow(() => checkSlot(r, slot('20:30'), now));      // last slot ends exactly at closing
  assert.throws(() => checkSlot(r, slot('12:10'), now), /time slots/);   // off the 30-minute grid
  assert.throws(() => checkSlot(r, slot('07:30'), now), /time slots/);   // before opening
  assert.throws(() => checkSlot(r, slot('21:00'), now), /time slots/);   // at closing
  assert.doesNotThrow(() => checkSlot(r, slot('10:30', 0), now));   // exactly 30 minutes away is allowed
  assert.throws(() => checkSlot(r, slot('10:00', 0), now), /at least 30 minutes/); // right now is too soon
  assert.throws(() => checkSlot(r, slot('12:00', 9), now), /7 days/);               // too far ahead
});
