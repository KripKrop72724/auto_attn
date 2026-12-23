import { expect, it } from 'vitest'
import { UPDATE_ACTION_ERRORS } from './software'

const sentence = (text: string) => UPDATE_ACTION_ERRORS.find(({ match }) => match.test(text))?.sentence

it('tells an up-to-date device apart from a running update', () => {
  expect(sentence('Nothing to update: this zone already runs 3.1.7.')).toBe('This device already has this version.')
  expect(sentence('Zone ZONE-ONE already runs campaign abc (1 device queued or updating).')).toBe('This device already has an update running.')
})
