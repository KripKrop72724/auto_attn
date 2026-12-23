import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FirmwareTabs } from './FirmwareTabs'

afterEach(cleanup)
const tab = (name: string) => screen.getByRole('tab', { name })

describe('the keyboard on the Firmware tabs', () => {
  it('goes with an arrow key to the tab that opens, also when that page draws its own row', () => {
    const onChange = vi.fn()
    const { unmount } = render(<FirmwareTabs section="prepare" onChange={onChange} />)
    tab('Prepare device').focus()
    fireEvent.keyDown(tab('Prepare device'), { key: 'ArrowRight' })
    expect(onChange).toHaveBeenCalledWith('releases')
    unmount()
    render(<FirmwareTabs section="releases" onChange={onChange} />)
    expect(document.activeElement).toBe(tab('Signed releases'))
  })

  it('is not taken away later when the page did not open after the arrow key', () => {
    // A secure write asks first, and the person stays: nothing opens.
    const { unmount } = render(<FirmwareTabs section="prepare" onChange={vi.fn()} />)
    fireEvent.keyDown(tab('Prepare device'), { key: 'ArrowRight' })
    unmount()
    render(<FirmwareTabs section="overview" onChange={vi.fn()} />)
    expect(document.activeElement).toBe(document.body)
  })
})
