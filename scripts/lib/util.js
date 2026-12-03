import fs from 'fs'

export function escapeHtml (value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

// Safe to embed inside a <script> tag or a .js file as a literal value
export function jsLiteral (value) {
  return JSON.stringify(value ?? null).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

export const alertScript = (message) => `<script>alert(${jsLiteral(message)})</script>`

// Replace {{TOKEN}} placeholders in a single pass so injected values are never re-scanned
export function render (template, values) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) => key in values ? String(values[key] ?? '') : match)
}

// Write to a temp file then rename, so a crash or power loss never leaves a half-written file
export function writeFileAtomic (file, data) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, data)
  fs.renameSync(tmp, file)
}

export function readText (file, fallback = '') {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}

// Order comments are stored inside a comma separated file with commas and newlines encoded
export const normalizeComment = (text) => String(text ?? '').replace(/\r\n?/g, '\n')
export const decodeComment = (stored) => String(stored ?? '').replaceAll('&#44;', ',').replaceAll('&#010;', '\n')
export const encodeComment = (text) => normalizeComment(text).replaceAll(',', '&#44;').replaceAll('\n', '&#010;')

// Strip characters that would break the simple comma separated data files
export const csvSafe = (value, maxLength = 200) => String(value ?? '').replace(/[,\s]+/g, ' ').trim().slice(0, maxLength)

export const isId = (value) => typeof value === 'string' && /^\d{1,15}$/.test(value)

export const timeNow = () => new Date().toTimeString().slice(0, 8)
