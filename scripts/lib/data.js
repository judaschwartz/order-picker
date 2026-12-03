import { ordersPath } from './config.js'
import { readText } from './util.js'

// Simple comma separated files written by this app (values never contain commas)
export const readRows = (file, fallback = '') => readText(file, fallback).split(/\r?\n/).filter(l => l.trim()).map(l => l.split(','))
export const writeRows = (rows) => rows.map(r => r.join(',')).join('\n')

export const readVolunteers = () => readRows(ordersPath('volunteers.csv'), 'ID,Name,Phone,Email,Age,Own,Start,End,ttl\n998,Admin,,,,,,,0')

export function volunteerNames (volunteers) {
  const names = {}
  volunteers.slice(1).forEach(v => { if (v[0]) names[v[0]] = v[1] || '' })
  return names
}

// The picker cell looks like "12-13-14:15" (picker-assist-assist, one group per pick attempt)
export const pickerGroups = (pickerCell) => String(pickerCell || '').split(':').filter(Boolean)
export const lastPickers = (pickerCell) => (pickerGroups(pickerCell).at(-1) || '').split('-').filter(Boolean)
