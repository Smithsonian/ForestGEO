export interface QuadratDimensionInput {
  dimx?: unknown;
  dimy?: unknown;
}

const DIMENSION_FIELDS = ['dimx', 'dimy'] as const;

export type QuadratDimensionLabels = Record<(typeof DIMENSION_FIELDS)[number], string>;

/** The labels the View Data grid and the Manual Entry Form both give the two sizes. */
export const FORM_DIMENSION_LABELS: QuadratDimensionLabels = { dimx: 'Dimension X', dimy: 'Dimension Y' };

/** The names the upload file's headers give the two sizes. The grid labels them differently and passes its own. */
export const UPLOAD_DIMENSION_LABELS: QuadratDimensionLabels = { dimx: 'dimx', dimy: 'dimy' };

function isFractionalNumber(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  const trimmed = String(value).trim();
  if (trimmed === '') return false;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && !Number.isInteger(parsed);
}

export const ECHO_PREVIEW_ELLIPSIS = '…';

/** Shortens text that a message repeats back. For display only: callers judge the whole text first. */
export function toEchoPreview(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}${ECHO_PREVIEW_ELLIPSIS}`;
}

/**
 * quadrats.DimensionX/DimensionY are INT columns, so MySQL rounds a fractional size (2.5 becomes 3)
 * without a warning. Returns the refusal message for an incoming row that would be rounded, or null.
 * Blank and non-numeric values are not judged here; the geometry parser reports those.
 */
export function fractionalQuadratDimensionError(
  quadratName: string,
  dimensions: QuadratDimensionInput,
  labels: QuadratDimensionLabels = UPLOAD_DIMENSION_LABELS,
  dimensionTextPreviewLength?: number
): string | null {
  const fractionalFields = DIMENSION_FIELDS.filter(field => isFractionalNumber(dimensions[field]));
  if (fractionalFields.length === 0) return null;

  const describeSize = (field: (typeof DIMENSION_FIELDS)[number]): string => {
    const sizeAsEntered = String(dimensions[field]).trim();
    return dimensionTextPreviewLength === undefined ? sizeAsEntered : toEchoPreview(sizeAsEntered, dimensionTextPreviewLength);
  };
  const described = fractionalFields.map(field => `${labels[field]}=${describeSize(field)}`).join(', ');
  return `Quadrat "${quadratName}" has a fractional size (${described}). Quadrat dimensions are stored as whole numbers, so enter ${labels.dimx} and ${labels.dimy} as whole numbers.`;
}
