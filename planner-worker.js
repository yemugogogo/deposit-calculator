import { solveJointCashflowAndPromo } from './planner.js';

self.addEventListener('message', (e) => {
  const { id, deposits, cashNeeds, promoPlans, options } = e.data || {};
  try {
    const result = solveJointCashflowAndPromo(deposits, cashNeeds, promoPlans, options);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
});
