import { APP_BASE, MAIN_SCREENS_PATH } from '../lib/appBase'
import { PREVIEW_WORDS } from '../words/home'

// The new screens are a preview at /new/ while the main screens own /
// (docs/add-ui-paths.md). This one line sits above each page's content, not in
// the header or menu, and links back to the main screens. A root build (the
// unit tests) shows nothing unless asked.
export function PreviewNotice({ show = APP_BASE !== '' }: { show?: boolean }) {
  if (!show) return null
  return (
    <p className="preview-notice" role="note">
      <span>{PREVIEW_WORDS.notice}</span>{' '}
      <a href={MAIN_SCREENS_PATH}>{PREVIEW_WORDS.back}</a>
    </p>
  )
}
