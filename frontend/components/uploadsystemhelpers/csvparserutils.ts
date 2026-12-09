/**
 * CSV Parser Utilities
 * Shared utility functions for CSV parsing across the upload system
 */

const DOUBLE_QUOTE = '"';
const SINGLE_QUOTE = "'";

/**
 * Parses a line with the specified delimiter, respecting quoted fields.
 * A double-quoted cell is returned without its enclosing quotes and with "" unescaped, matching
 * Papa Parse, which performs the real upload parse. Single-quoted cells keep their quotes.
 *
 * @param line - The CSV line to parse
 * @param delimiter - The delimiter character (e.g., ',', '\t', '|')
 * @returns Array of column values
 */
export function parseLineWithDelimiter(line: string, delimiter: string): string[] {
  const columns: string[] = [];
  let currentColumn = '';
  let insideQuotes = false;
  let quoteChar = '';

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const startsCell = currentColumn.trim() === '';

    if (!insideQuotes && char === DOUBLE_QUOTE && startsCell) {
      insideQuotes = true;
      quoteChar = DOUBLE_QUOTE;
      currentColumn = '';
    } else if (!insideQuotes && char === SINGLE_QUOTE) {
      insideQuotes = true;
      quoteChar = SINGLE_QUOTE;
      currentColumn += char;
    } else if (insideQuotes && char === quoteChar) {
      const isEscapedQuote = i + 1 < line.length && line[i + 1] === quoteChar;
      if (isEscapedQuote) {
        currentColumn += quoteChar === DOUBLE_QUOTE ? char : char + char;
        i++;
      } else {
        insideQuotes = false;
        if (quoteChar === SINGLE_QUOTE) currentColumn += char;
      }
    } else if (!insideQuotes && char === delimiter) {
      columns.push(currentColumn.trim());
      currentColumn = '';
    } else {
      currentColumn += char;
    }
  }

  columns.push(currentColumn.trim());

  return columns;
}
