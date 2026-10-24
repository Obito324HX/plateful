// Pure logic tests for the estimated ready time: no database needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeEstimate } = require('../src/services/eta');

test('without enough history the estimate is prep time plus 3 minutes per order ahead', () => {
  assert.deepEqual(computeEstimate({ itemPrep: 15, ahead: 0, observedAvg: null, samples: 0 }), { minutes: 15, learned: false });
  assert.equal(computeEstimate({ itemPrep: 20, ahead: 4, observedAvg: 40, samples: 4 }).minutes, 32);
});

test('with enough history it meets halfway between menu prep time and the real average', () => {
  const r = computeEstimate({ itemPrep: 15, ahead: 0, observedAvg: 35, samples: 10 });
  assert.equal(r.minutes, 25);
  assert.equal(r.learned, true);
});

test('a fast kitchen lowers the estimate and a slow one raises it', () => {
  const fast = computeEstimate({ itemPrep: 20, ahead: 2, observedAvg: 10, samples: 20 }).minutes;
  const slow = computeEstimate({ itemPrep: 20, ahead: 2, observedAvg: 50, samples: 20 }).minutes;
  assert.ok(fast < 20 + 2 * 3 + 1);
  assert.ok(slow > fast);
});

test('the queue allowance is capped and odd values are tolerated', () => {
  assert.equal(computeEstimate({ itemPrep: 10, ahead: 100, observedAvg: null, samples: 0 }).minutes, 70);
  assert.equal(computeEstimate({ itemPrep: null, ahead: -2, observedAvg: null, samples: 0 }).minutes, 15);
  assert.equal(computeEstimate({ itemPrep: 10, ahead: 0, observedAvg: 500, samples: 9 }).minutes, 50);
});
