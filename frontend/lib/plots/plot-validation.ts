import type { PlotRDS } from '@/lib/db/definitions/zones';
import { parseEpsgForSave } from '@/lib/plots/plot-epsg';

type ValidatedPlotField = 'plotName' | 'dimensionX' | 'dimensionY' | 'area' | 'globalX' | 'globalY' | 'globalZ' | 'globalCoordinatesEPSG';

export type PlotFieldErrors = Partial<Record<ValidatedPlotField, string>>;

const isBlank = (raw: unknown): boolean => raw === undefined || raw === null || String(raw).trim() === '';

function parseFinite(raw: unknown): number {
  return typeof raw === 'number' ? raw : Number(String(raw).trim());
}

/**
 * Validates the plot edit form. Name is required (after trimming). Dimensions and area are
 * optional, but when entered must be finite and strictly positive. Global coordinates are
 * optional and may be negative (signed geographic coordinates are valid) but must be finite.
 * The EPSG code reuses parseEpsgForSave; blank means "not recorded".
 */
export function validatePlot(plot: PlotRDS): PlotFieldErrors {
  const errors: PlotFieldErrors = {};

  if (isBlank(plot.plotName)) {
    errors.plotName = 'Plot name is required.';
  }

  const positiveFields: [keyof PlotRDS & ('dimensionX' | 'dimensionY' | 'area'), string][] = [
    ['dimensionX', 'X dimension'],
    ['dimensionY', 'Y dimension'],
    ['area', 'Plot area']
  ];
  for (const [key, label] of positiveFields) {
    const raw = plot[key];
    if (isBlank(raw)) continue;
    const value = parseFinite(raw);
    if (!Number.isFinite(value) || value <= 0) {
      errors[key] = `${label} must be a number greater than zero.`;
    }
  }

  const coordinateFields: [keyof PlotRDS & ('globalX' | 'globalY' | 'globalZ'), string][] = [
    ['globalX', 'Global X-coordinate'],
    ['globalY', 'Global Y-coordinate'],
    ['globalZ', 'Global Z-coordinate']
  ];
  for (const [key, label] of coordinateFields) {
    const raw = plot[key];
    if (isBlank(raw)) continue;
    if (!Number.isFinite(parseFinite(raw))) {
      errors[key] = `${label} must be a number.`;
    }
  }

  const epsg = parseEpsgForSave(plot.globalCoordinatesEPSG);
  if (!epsg.ok) {
    errors.globalCoordinatesEPSG = epsg.error;
  }

  return errors;
}

const PLOT_COLUMN_BY_FIELD: Record<ValidatedPlotField, string> = {
  plotName: 'PlotName',
  dimensionX: 'DimensionX',
  dimensionY: 'DimensionY',
  area: 'Area',
  globalX: 'GlobalX',
  globalY: 'GlobalY',
  globalZ: 'GlobalZ',
  globalCoordinatesEPSG: 'GlobalCoordinatesEPSG'
};
const VALIDATED_PLOT_FIELDS = Object.keys(PLOT_COLUMN_BY_FIELD) as ValidatedPlotField[];

type PlotColumns = Record<string, unknown>;

function plotFromColumns(columns: PlotColumns): PlotRDS {
  const plot: Record<string, unknown> = {};
  for (const field of VALIDATED_PLOT_FIELDS) plot[field] = columns[PLOT_COLUMN_BY_FIELD[field]];
  return plot as PlotRDS;
}

/** Blank equals blank, numbers compare as numbers ("250000.000000" from MySQL equals 250000), everything else as trimmed text. */
function plotValuesDiffer(requested: unknown, stored: unknown): boolean {
  if (isBlank(requested) && isBlank(stored)) return false;
  if (isBlank(requested) || isBlank(stored)) return true;
  const requestedNumber = parseFinite(requested);
  const storedNumber = parseFinite(stored);
  if (Number.isFinite(requestedNumber) && Number.isFinite(storedNumber)) return requestedNumber !== storedNumber;
  return String(requested).trim() !== String(stored).trim();
}

/** Server-side form of validatePlot for a plot about to be created, given as database columns (PlotName, Area, ...). */
export function validateNewPlotColumns(columns: PlotColumns): PlotFieldErrors {
  return validatePlot(plotFromColumns(columns));
}

/**
 * Server-side form of validatePlot for an edit. Only the fields the request really changes are judged, so a
 * plot that already holds an old bad value can still be edited elsewhere.
 */
export function validateChangedPlotColumns(requestedColumns: PlotColumns, storedColumns: PlotColumns): PlotFieldErrors {
  const errors = validatePlot(plotFromColumns({ ...storedColumns, ...requestedColumns }));
  const changedErrors: PlotFieldErrors = {};
  for (const field of VALIDATED_PLOT_FIELDS) {
    const column = PLOT_COLUMN_BY_FIELD[field];
    if (errors[field] && column in requestedColumns && plotValuesDiffer(requestedColumns[column], storedColumns[column])) changedErrors[field] = errors[field];
  }
  return changedErrors;
}
