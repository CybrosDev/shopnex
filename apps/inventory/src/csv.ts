// Tables as text, for spreadsheets.

/** The delimiter that the first row has most of, outside quotes. A table copied from a spreadsheet has tabs */
export function delimiterOf(csv: string): string {
  const header = /^(?:"[^"]*"|[^"\r\n])*/.exec(csv)![0].replace(/"[^"]*"/g, '')
  const count = (delimiter: string) => header.split(delimiter).length
  return [',', ';', '\t'].reduce((best, next) => (count(next) > count(best) ? next : best))
}

/** The cells of each row. An empty row is one empty cell, so that rows can be counted; those at the end are left out */
export function parseCsv(csv: string): string[][] {
  const source = csv.replace(/^\uFEFF/, '')
  const delimiter = delimiterOf(source)
  const rows: string[][] = [[]]
  let cell = ''
  let quoted = false
  const endCell = () => {
    rows.at(-1)!.push(cell)
    cell = ''
  }
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!
    if (quoted) {
      if (char !== '"') cell += char
      else if (source[i + 1] === '"') cell += source[++i]!
      else quoted = false
    } else if (char === '"' && cell === '') quoted = true
    else if (char === delimiter) endCell()
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[i + 1] === '\n') i++
      endCell()
      rows.push([])
    } else cell += char
  }
  endCell()
  while (rows.at(-1)?.every((value) => value.trim() === '')) rows.pop()
  return rows
}

/** `amount`: a number that keeps its decimals, such as -5.50. Never text that somebody typed */
export type Cell = string | number | null | { amount: string }

/** With a BOM, for Excel. Text that a spreadsheet would run as a formula gets a leading ' */
export function toCsv(rows: Cell[][]): string {
  const cell = (value: Cell) => {
    if (value !== null && typeof value === 'object') return value.amount
    if (typeof value !== 'string') return value === null ? '' : String(value)
    const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
    return /[",;\t\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
  }
  return `\uFEFF${rows.map((row) => `${row.map(cell).join(',')}\r\n`).join('')}`
}
