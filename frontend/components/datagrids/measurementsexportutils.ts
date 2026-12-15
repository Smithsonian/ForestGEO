import Papa from 'papaparse';
import type { ErrorMap } from '@/config/macros/uploadsystemmacros';
import { bitToBoolean } from '@/config/macros';
import { FormType, getTableHeaders } from '@/config/macros/formdetails';
import { toCalendarDayString } from '@/config/dateformats';
import { formatMeasurementDateForCsv } from '@/components/datagrids/measurementdatecolumn';

export function getMeasurementCsvErrorValue(row: Record<string, unknown>, validationErrors: ErrorMap): string | null {
  const existingValue = row.Errors ?? row.errors;
  if (typeof existingValue === 'string' && existingValue.trim() !== '') {
    return existingValue;
  }

  const measurementID = Number(row.CoreMeasurementID ?? row.coreMeasurementID);
  if (!Number.isFinite(measurementID) || !validationErrors[measurementID]) {
    return null;
  }

  const fallbackDescriptions = validationErrors[measurementID].errors.flatMap(error =>
    error.validationPairs.map(pair => pair.description?.trim()).filter((description): description is string => Boolean(description))
  );
  const uniqueDescriptions = Array.from(new Set(fallbackDescriptions));
  return uniqueDescriptions.length > 0 ? uniqueDescriptions.join('; ') : null;
}

const CSV_NEWLINE = '\n';
const CSV_NULL_TEXT = 'NULL';
const NON_EXPORTED_COLUMNS = ['CoreMeasurementID', 'SpeciesID', 'QuadratID', 'PlotID', 'CensusID'];

export const EXPORT_FAILED_SNACKBAR_MESSAGE = 'Export failed. No file was downloaded; please try again.';

export class ExportRequestFailedError extends Error {
  constructor(
    readonly requestLabel: string,
    readonly status: number
  ) {
    super(`${requestLabel} failed with HTTP ${status}`);
    this.name = 'ExportRequestFailedError';
  }
}

export async function readExportResponse<Body>(response: Response, requestLabel: string): Promise<Body> {
  if (!response.ok) {
    throw new ExportRequestFailedError(requestLabel, response.status);
  }
  return (await response.json()) as Body;
}

export function writeCsv(headers: string[], rows: unknown[][]): string {
  return Papa.unparse({ fields: headers, data: rows }, { newline: CSV_NEWLINE }) + CSV_NEWLINE;
}

function tableCsvCell(header: string, row: Record<string, unknown>, validationErrors: ErrorMap): unknown {
  const value = header === 'Errors' || header === 'errors' ? getMeasurementCsvErrorValue(row, validationErrors) : row[header];
  if (header === 'IsValidated') return row[header] === null || row[header] === undefined ? CSV_NULL_TEXT : bitToBoolean(row[header]);
  if (header === 'MeasurementDate') return formatMeasurementDateForCsv(value);
  if (Object.prototype.toString.call(value) === '[object Object]') return JSON.stringify(value);
  return value ?? CSV_NULL_TEXT;
}

export function buildMeasurementsTableCsv(rows: Record<string, unknown>[], validationErrors: ErrorMap): string {
  const headers = Object.keys(rows[0] ?? {}).filter(header => !NON_EXPORTED_COLUMNS.includes(header));
  return writeCsv(
    headers,
    rows.map(row => headers.map(header => tableCsvCell(header, row, validationErrors)))
  );
}

export const MEASUREMENTS_FORM_CSV_HEADERS = [...getTableHeaders(FormType.measurements).map(header => header.label), 'stemID', 'treeID'];
const FORM_SOURCE_COLUMN: Record<string, string> = {
  measurementID: 'CoreMeasurementID',
  tag: 'TreeTag',
  stemtag: 'StemTag',
  spcode: 'SpeciesCode',
  quadrat: 'QuadratName',
  lx: 'StemLocalX',
  ly: 'StemLocalY',
  px: 'StemPlotX',
  py: 'StemPlotY',
  dbh: 'MeasuredDBH',
  hom: 'MeasuredHOM',
  comments: 'Description',
  stemID: 'StemGUID',
  treeID: 'TreeID'
};

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function formCsvCell(header: string, row: Record<string, unknown>, validationErrors: ErrorMap): string {
  const value = formCellValue(header, row, validationErrors);
  return isBlank(value) ? '' : String(value);
}

function formCellValue(header: string, row: Record<string, unknown>, validationErrors: ErrorMap): unknown {
  switch (header) {
    case 'date':
      return toCalendarDayString(row.MeasurementDate as string | Date | null | undefined);
    case 'codes':
      return isBlank(row.RawCodes) ? row.Attributes : row.RawCodes;
    case 'errors':
      return getMeasurementCsvErrorValue(row, validationErrors);
    case 'publishedstemid':
      return null;
    default:
      return row[FORM_SOURCE_COLUMN[header]];
  }
}

/** Same rows as the Table CSV, projected to the upload form's columns and written as text exactly as stored. */
export function buildMeasurementsFormCsv(rows: Record<string, unknown>[], validationErrors: ErrorMap): string {
  return writeCsv(
    MEASUREMENTS_FORM_CSV_HEADERS,
    rows.map(row => MEASUREMENTS_FORM_CSV_HEADERS.map(header => formCsvCell(header, row, validationErrors)))
  );
}
