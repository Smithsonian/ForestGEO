const MEASUREMENT_DISPLAY_DECIMAL_PLACES = 2;

/**
 * Two decimals, always shown: mysql2 returns DECIMAL columns as
 * strings, so a raw '120.000000' becomes '120.00' and '12.345679' becomes '12.35'. Display only; the
 * stored value keeps its six decimals. Non-numeric input is returned unchanged.
 */
export function formatMeasurementForDisplay(value: unknown): string {
  const numericValue = Number(value);
  if (!Number.isFinite(numericValue)) return String(value);
  return numericValue.toFixed(MEASUREMENT_DISPLAY_DECIMAL_PLACES);
}
