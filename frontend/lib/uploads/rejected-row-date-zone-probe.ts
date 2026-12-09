import { FileRow, FormType } from '@/config/macros/formdetails';
import { resolveMeasurementChunk, withPlainRejectedRowDates } from '@/lib/column-mapping/measurement-rows';
import { toFailedMeasurementRequestRows } from '@/components/uploadsystemhelpers/failedmeasurementrequestrows';

const SERVER_ROLE = 'server';
const BROWSER_ROLE = 'browser';
const PLOT_ID = 1;
const CENSUS_ID = 1;
const REJECTED_FILE_DATE = '2024-06-15';
const CSV_HEADERS = ['tag', 'spcode', 'quadrat', 'date'];

function timezoneOffsetMinutes(): number {
  return new Date(2024, 5, 15).getTimezoneOffset();
}

function serverResponseBody(): string {
  const resolved = resolveMeasurementChunk([{ tag: '', spcode: 'abc', quadrat: 'q1', date: REJECTED_FILE_DATE }], CSV_HEADERS.length, {
    formType: FormType.measurements,
    uploadMode: 'other',
    delimiter: ',',
    requiredHeaders: [{ label: 'tag' }, { label: 'spcode' }, { label: 'quadrat' }],
    csvHeaders: CSV_HEADERS
  });
  return JSON.stringify({ failingRows: withPlainRejectedRowDates(resolved.invalidRows) });
}

function browserRequestDates(responseBody: string): { serverRejected: string | null; browserRejected: string | null } {
  const serverRejectedRows: FileRow[] = JSON.parse(responseBody).failingRows;
  const localDateRejectedByBrowser = { tag: 'T1', date: new Date(2024, 5, 15) } as unknown as FileRow;
  return {
    serverRejected: toFailedMeasurementRequestRows(serverRejectedRows, PLOT_ID, CENSUS_ID)[0].date,
    browserRejected: toFailedMeasurementRequestRows([localDateRejectedByBrowser], PLOT_ID, CENSUS_ID)[0].date
  };
}

const [role, responseBody] = process.argv.slice(2);
if (role === SERVER_ROLE) {
  console.log(JSON.stringify({ timezoneOffsetMinutes: timezoneOffsetMinutes(), responseBody: serverResponseBody() }));
} else if (role === BROWSER_ROLE) {
  console.log(JSON.stringify({ timezoneOffsetMinutes: timezoneOffsetMinutes(), ...browserRequestDates(responseBody) }));
} else {
  throw new Error(`Unknown role "${role}": expected ${SERVER_ROLE} or ${BROWSER_ROLE}`);
}
