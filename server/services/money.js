export const toMinorUnits = (amount) => {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new RangeError('Amount must be a positive finite number.');
  }

  const minorUnits = Math.round((amount + Number.EPSILON) * 100);
  if (!Number.isSafeInteger(minorUnits) || minorUnits <= 0) {
    throw new RangeError('Amount exceeds the supported currency precision.');
  }

  return minorUnits;
};
