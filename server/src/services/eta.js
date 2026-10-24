// Estimated ready time. Starts from the slowest item's preparation time, then adjusts for how fast
// the kitchen has really been working lately and for how many orders are already waiting.
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// itemPrep:    minutes the slowest item in the order takes (set by the restaurant)
// ahead:       orders already in the kitchen (placed, accepted or preparing)
// observedAvg: average real minutes from "placed" to "ready" over recent orders (or null)
// samples:     how many recent orders that average is based on
function computeEstimate({ itemPrep, ahead, observedAvg, samples }) {
  const prep = Number(itemPrep) > 0 ? Number(itemPrep) : 15;
  const learned = samples >= 5 && Number(observedAvg) > 0;
  // With enough history, meet halfway between the menu's prep time and what the kitchen actually does.
  const base = learned ? Math.round((prep + clamp(Number(observedAvg), 5, 90)) / 2) : prep;
  // Each order ahead adds a few minutes: 3 by default, 2 to 6 once the kitchen's real pace is known.
  const perOrder = learned ? clamp(Math.round(Number(observedAvg) / 4), 2, 6) : 3;
  const queue = Math.min(Math.max(0, ahead) * perOrder, 60);
  return { minutes: base + queue, learned };
}

module.exports = { computeEstimate };
