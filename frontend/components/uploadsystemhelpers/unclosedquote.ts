import Papa, { type ParseError } from 'papaparse';

const UNCLOSED_QUOTE_ERROR_CODE: ParseError['code'] = 'MissingQuotes';
const IDENTIFYING_CELL_COUNT = 2;

/**
 * An unclosed quote swallows every row after it into one cell. Returns the message to show when Papa
 * reported one at the end of its input, naming the row (the last one parsed) by its first cells.
 */
export function unclosedQuoteMessage(errors: ParseError[], lastRow: unknown): string | null {
  if (!errors.some(error => error.code === UNCLOSED_QUOTE_ERROR_CODE)) return null;
  const firstCells = Object.values(lastRow ?? {}).slice(0, IDENTIFYING_CELL_COUNT);
  return `The row starting with "${firstCells.join(', ')}" opens a quotation mark that is never closed, so every row after it would be read as part of that cell.`;
}

/**
 * Looks for an unclosed quote in the whole file. Read as one chunk: with smaller ones Papa parses the
 * growing unfinished row again for every chunk.
 */
export function findUnclosedQuote(file: File, delimiter: string): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let message: string | null = null;
    Papa.parse<string[]>(file, {
      delimiter,
      header: false,
      chunkSize: file.size + 1,
      step(result) {
        message ??= unclosedQuoteMessage(result.errors, result.data);
      },
      complete: () => resolve(message),
      error: (error: Error) => reject(error)
    });
  });
}
