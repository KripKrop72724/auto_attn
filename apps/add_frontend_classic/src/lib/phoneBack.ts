type BackWatcher = { onclose: (() => void) | null; destroy: () => void }

/**
 * On Android the phone's Back closes what is open on top (a window, a sheet, the More menu)
 * instead of leaving the page. Returns a function that stops it.
 * Browsers without CloseWatcher (iPhone, Firefox) keep working as before.
 */
export function closeOnPhoneBack(close: () => void) {
  const Watcher = (window as unknown as { CloseWatcher?: new () => BackWatcher }).CloseWatcher
  if (!Watcher) return () => {}
  let stopped = false
  let watcher: BackWatcher | undefined
  const watch = () => {
    watcher = new Watcher()
    watcher.onclose = () => {
      close()
      // A window that refuses to close while it is sending must still catch the next Back.
      window.setTimeout(() => { if (!stopped) watch() }, 0)
    }
  }
  watch()
  return () => {
    stopped = true
    watcher?.destroy()
  }
}
