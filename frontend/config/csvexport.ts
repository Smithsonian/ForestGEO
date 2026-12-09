/**
 * Starts every CSV the server sends for download. Excel opened by double-click reads a CSV as UTF-8
 * only when it begins with this mark; without it, accented names such as "José" show as mojibake.
 * The app's own upload parsers strip it, so an exported file can be uploaded again unchanged.
 */
export const UTF8_BYTE_ORDER_MARK = '﻿';
