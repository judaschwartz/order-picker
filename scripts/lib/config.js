import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const WWW_DIR = join(ROOT, 'www')

// Default season prefix: "P26" (Pesach) for Jan-Jun, "S26" (Sukkos) for Jul-Dec
function defaultPrefix (now = new Date()) {
  return (now.getMonth() + 1 > 6 ? 'S' : 'P') + String(now.getFullYear()).slice(-2)
}

export const ORDER_PREFIX = process.env.ORDER_PREFIX || defaultPrefix()
export const ORDERS_DIR = join(ROOT, 'orders', ORDER_PREFIX)
export const ordersPath = (...parts) => join(ORDERS_DIR, ...parts)

export const TEST_ORDER_MIN_ID = 990
