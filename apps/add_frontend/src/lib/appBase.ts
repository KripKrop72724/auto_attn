// Browser URLs for the new screens, which are a preview under /new/ while the
// main screens own / (docs/add-ui-paths.md). The router already knows the base
// (basename), so values passed to navigate() stay as they are; only plain
// href and src attributes, which the browser opens itself, need the prefix.

/** '/new' in the built app, '' in unit tests and on a root build. */
export const APP_BASE = import.meta.env.BASE_URL.replace(/\/+$/, '')

/** The main screens (apps/add_frontend_classic) at the root of the site. */
export const MAIN_SCREENS_PATH = '/'

/** The State Life logo from this app's own files. */
export const LOGO_SRC = `${import.meta.env.BASE_URL}state-life-logo.png`

// Server addresses and the public status page are the same for every screen set.
const SHARED = /^\/(?:api|events|health)(?:[/?#]|$)|^\/status\/?(?:[?#]|$)/

/**
 * A page address inside this app as the browser needs it: '/devices/x'
 * becomes '/new/devices/x'. Server addresses (/api/, /events/, /health/),
 * /status, '#…', full URLs and already prefixed paths are left unchanged.
 */
export function appHref(path: string, base: string = APP_BASE): string {
  if (!base || !path.startsWith('/') || path.startsWith('//')) return path
  if (SHARED.test(path)) return path
  if (path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}?`)) return path
  return `${base}${path}`
}
