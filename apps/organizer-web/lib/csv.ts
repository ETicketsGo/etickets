/*
  A table the person is already looking at, as a CSV file. Built in the browser from rows the
  page has loaded, so it holds exactly what the screen showed and nothing the viewer could not
  already read.

  Every cell that a spreadsheet would treat as a formula (= + - @, or a leading tab or carriage
  return) is prefixed with a single quote. A booking reference or a provider id is not a formula,
  but a field an outsider can influence must never become one in somebody's spreadsheet.
*/
export type CsvCell = string | number | null | undefined;

function cell(value: CsvCell): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  const plainNumber = /^-?\d+(\.\d+)?$/.test(text);
  if (typeof value === 'string' && !plainNumber && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(header: string[], rows: CsvCell[][]): string {
  return [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

/** Minor units as a plain decimal for a spreadsheet: 25398 -> "253.98". No symbol, no grouping. */
export function minorAsDecimal(minor: number, exponent = 2): string {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  if (exponent === 0) return `${sign}${abs}`;
  const unit = 10 ** exponent;
  return `${sign}${Math.floor(abs / unit)}.${String(abs % unit).padStart(exponent, '0')}`;
}

export function downloadCsv(filename: string, csv: string) {
  // A byte-order mark so a spreadsheet opens the rupee sign and accented names correctly.
  const url = URL.createObjectURL(new Blob(['﻿', csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
