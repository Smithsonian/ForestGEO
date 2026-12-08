import type { FileRow } from '@/config/macros/formdetails';
import { toRejectedRowDate } from '@/lib/column-mapping/measurement-rows';

/** The body rows POST /api/batchedupload records as failed measurements, one per row the server rejected. */
export function toFailedMeasurementRequestRows(rejectedRows: FileRow[], plotID: number, censusID: number) {
  return rejectedRows.map(row => ({
    plotID,
    censusID,
    tag: row.tag || null,
    stemTag: row.stemtag || null,
    spCode: row.spcode || null,
    quadrat: row.quadrat || null,
    // Preserve numeric zero here and below. The server boundary performs the authoritative
    // finite-number normalization so malformed rejected values become NULL
    // consistently with the background-worker path.
    x: row.lx ?? null,
    y: row.ly ?? null,
    plotX: row.px ?? null,
    plotY: row.py ?? null,
    dbh: row.dbh ?? null,
    hom: row.hom ?? null,
    date: toRejectedRowDate(row.date),
    codes: row.codes || null,
    comments: row.comments || null,
    failureReasons: row.failureReason || undefined
  }));
}
