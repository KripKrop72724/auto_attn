import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useShownTab } from './shownTab'

const box = (left: number, right: number) => ({ left, right, width: right - left, top: 0, bottom: 44, height: 44, x: left, y: 0, toJSON: () => ({}) }) as DOMRect

function Row({ chosen, mark }: { chosen: string; mark: 'aria-selected' | 'aria-pressed' }) {
  const strip = useShownTab(chosen)
  return <div ref={strip} data-testid="row">{['One', 'Two'].map((name) => <button key={name} {...{ [mark]: chosen === name }}>{name}</button>)}</div>
}

/** The row is 328 wide. "One" is in view, "Two" is outside its right edge. */
const layOut = () => vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
  if (this.textContent === 'One') return box(0, 100)
  return this.textContent === 'Two' ? box(340, 440) : box(0, 328)
})

afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('useShownTab', () => {
  it.each(['aria-selected', 'aria-pressed'] as const)('brings the chosen button into the row (%s)', (mark) => {
    layOut()
    const { getByTestId, rerender } = render(<Row chosen="One" mark={mark} />)
    expect(getByTestId('row').scrollLeft).toBe(0)
    rerender(<Row chosen="Two" mark={mark} />)
    expect(getByTestId('row').scrollLeft).toBe(226)
  })
})
