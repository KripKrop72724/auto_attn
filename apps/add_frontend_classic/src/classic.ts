// The classic dashboard is the main app again and is served at /.
// The new screens are a preview at /new/ (see docs/add-ui-paths.md).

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

/** For a row that is a button: Ctrl/Cmd click and the middle button open its page in a new tab, a plain click calls open. */
export function newTabOr(path: string, open: () => void) {
  const inNewTab = () => { window.open(withBase(path), '_blank', 'noopener') }
  return {
    onClick: (event: { ctrlKey: boolean; metaKey: boolean }) => { if (event.ctrlKey || event.metaKey) inNewTab(); else open() },
    onAuxClick: (event: { button: number }) => { if (event.button === 1) inNewTab() },
    // On Windows the middle button would start the scroll mode instead.
    onMouseDown: (event: { button: number; preventDefault: () => void }) => { if (event.button === 1) event.preventDefault() },
  }
}

const LAST_USERNAME_KEY = 'add:last-username'

/** The name that last signed in on this computer, or '' when nobody has. */
export function lastUsername() {
  try { return window.localStorage.getItem(LAST_USERNAME_KEY) ?? '' } catch { return '' }
}

/** Keeps the name (never the password), so this computer still asks only for the password. */
export function rememberUsername(username: string) {
  try { window.localStorage.setItem(LAST_USERNAME_KEY, username) } catch { /* storage is switched off: the name is typed again */ }
}
