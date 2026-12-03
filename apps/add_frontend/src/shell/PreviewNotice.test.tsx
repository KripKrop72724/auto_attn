import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { PreviewNotice } from './PreviewNotice'

describe('PreviewNotice', () => {
  it('says these are the new screens and links back to the main screens at /', () => {
    render(<PreviewNotice show />)
    expect(screen.getByRole('note').textContent).toContain('You are trying the new screens (preview).')
    expect(screen.getByRole('link', { name: 'Back to the main screens' }).getAttribute('href')).toBe('/')
  })

  it('shows nothing on a root build', () => {
    const { container } = render(<PreviewNotice />)
    expect(container.textContent).toBe('')
  })
})
