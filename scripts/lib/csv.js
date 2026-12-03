// Minimal RFC 4180 CSV parser: handles quoted fields, escaped quotes, CRLF and a UTF-8 BOM
export function parseCsv (text, { strict = false } = {}) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  text = String(text).replace(/^\uFEFF/, '')
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (c === '"') inQuotes = false
      else field += c
    } else if (c === '"') inQuotes = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field); rows.push(row); row = []; field = ''
    } else field += c
  }
  if (strict && inQuotes) throw new Error(`unclosed quote (") in row ${rows.length + 1}`)
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows
}

export function csvCell (value) {
  const s = value === undefined || value === null ? '' : String(value)
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

export const toCsvRow = (cells) => cells.map(csvCell).join(',')
