// KOVAL CRYPTO LIVE — paper trading risk gate (no exchange order placement).
export const CONFIG = Object.freeze({
  symbol: 'HYPEUSDT', capitalUSDT: 50, maxLeverage: 3,
  riskPerTradeUSDT: 0.5, maxDailyLossUSDT: 1.5,
  maxConcurrentPositions: 1
});
export function validateProposal({side, entry, stop, quantity, availableUSDT = CONFIG.capitalUSDT, dailyRealizedPnlUSDT = 0, openPositions = 0}) {
  const reasons = [];
  if (!['Buy','Sell'].includes(side)) reasons.push('invalid side');
  if (![entry,stop,quantity,availableUSDT,dailyRealizedPnlUSDT].every(Number.isFinite)) reasons.push('non-finite input');
  if (!(entry > 0 && stop > 0 && quantity > 0)) reasons.push('invalid price or quantity');
  if (side === 'Buy' && !(stop < entry)) reasons.push('long stop must be below entry');
  if (side === 'Sell' && !(stop > entry)) reasons.push('short stop must be above entry');
  const notional = entry * quantity;
  const grossStopRisk = Math.abs(entry - stop) * quantity;
  // Conservative estimate; replace with current Bybit fee schedule before live deployment.
  const estimatedRoundTripFees = notional * 0.0012;
  const estimatedSlippage = notional * 0.001;
  const riskWithCosts = grossStopRisk + estimatedRoundTripFees + estimatedSlippage;
  if (!(riskWithCosts <= CONFIG.riskPerTradeUSDT)) reasons.push('risk cap exceeded');
  if (!(notional <= availableUSDT * CONFIG.maxLeverage)) reasons.push('leverage cap exceeded');
  if (dailyRealizedPnlUSDT <= -CONFIG.maxDailyLossUSDT) reasons.push('daily loss lockout');
  if (openPositions >= CONFIG.maxConcurrentPositions) reasons.push('position limit');
  return {accepted: reasons.length === 0, reasons, notional, grossStopRisk, estimatedRoundTripFees, estimatedSlippage, riskWithCosts, mode:'PAPER_ONLY'};
}
