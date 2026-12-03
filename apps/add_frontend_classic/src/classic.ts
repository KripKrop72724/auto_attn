// The classic dashboard is the main app again and is served at /.
// The new screens are a preview at /new/ (see docs/add-classic-screens.md).

/** Router basename and URL prefix of this app. Empty because it is served at /; matches `base` in vite.config.ts. */
export const CLASSIC_BASE = ''

/** Where "Try the new screens (preview)" goes. */
export const NEW_SCREENS_PATH = '/new/'

/** Prefixes an app path (for example "/fleet") with CLASSIC_BASE for plain links and history calls. */
export function withBase(path: string) {
  return `${CLASSIC_BASE}${path.startsWith('/') ? path : `/${path}`}`
}

/** The State Life logo from this app's own public folder. */
export const LOGO_SRC = `${import.meta.env.BASE_URL}state-life-logo.png`
