import { describe, it, expect } from 'vitest'
import { canPlay } from '../../src/shared/health.js'
import { healthState } from '../../src/main/healthCheck.js'

describe('canPlay', () => {
  it('allows playing while the source is fine, slow, or only waiting to be updated', () => {
    for (const h of [healthState('ok'), healthState('checking'), healthState('source-slow'), healthState('updating', { waiting: true })]) {
      expect(canPlay(h)).toBe(true)
    }
  })
  it('blocks during a real update and when playing cannot work', () => {
    for (const reason of ['updating', 'missing-tools', 'offline', 'source-down']) {
      expect(canPlay(healthState(reason))).toBe(false)
    }
    expect(canPlay(null)).toBe(false)
  })
})
