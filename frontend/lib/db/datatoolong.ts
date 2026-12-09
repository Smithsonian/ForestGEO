const DATA_TOO_LONG_ERROR_CODE = 'ER_DATA_TOO_LONG';
const DATA_TOO_LONG_COLUMN_PATTERN = /Data too long for column '(\w+)'/;
// Generated from several user-entered columns, so it overflows when those add up; users never see or fill it.
const GENERATED_SIGNATURE_COLUMN = 'unique_sig';
const VALUES_TOO_LONG_TOGETHER_MESSAGE = 'These values are too long together. Shorten the longer text fields and try again.';

function humanizedColumnName(column: string): string {
  return column.replace(/([a-z])([A-Z])/g, '$1 $2');
}

/**
 * The sentence for MySQL's over-long-value error, or undefined for any other error. Only the column name is
 * taken from the MySQL message; no SQL text is passed on.
 */
export function dataTooLongMessage(error: unknown): string | undefined {
  if ((error as { code?: unknown } | null)?.code !== DATA_TOO_LONG_ERROR_CODE) return undefined;
  const column = DATA_TOO_LONG_COLUMN_PATTERN.exec((error as Error).message)?.[1];
  if (!column || column === GENERATED_SIGNATURE_COLUMN) return VALUES_TOO_LONG_TOGETHER_MESSAGE;
  return `The value entered for ${humanizedColumnName(column)} is too long. Shorten it and try again.`;
}
