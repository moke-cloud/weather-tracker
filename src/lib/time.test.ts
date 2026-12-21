import { describe, it, expect } from 'vitest'
import { parseJst, formatJst, floorToHour } from './time'

describe('parseJst', () => {
  it('タイムゾーン表記の無い時刻は日本時間として読む', () => {
    expect(parseJst('2026-12-20T21:00')).toBe(Date.parse('2026-12-20T12:00:00Z'))
    expect(parseJst('2026-12-20T21:40:00')).toBe(Date.parse('2026-12-20T12:40:00Z'))
  })

  it('タイムゾーン表記があればそのまま読む', () => {
    expect(parseJst('2026-12-20T12:00:00.000Z')).toBe(Date.parse('2026-12-20T12:00:00Z'))
    expect(parseJst('2026-12-20T21:00:00+09:00')).toBe(Date.parse('2026-12-20T12:00:00Z'))
  })
})

describe('formatJst / floorToHour', () => {
  it('epoch ms を日本時間の文字列にする', () => {
    expect(formatJst(Date.parse('2026-12-20T12:00:00Z'))).toBe('2026-12-20T21:00')
  })

  it('正時へ切り捨てる', () => {
    expect(floorToHour(Date.parse('2026-12-20T12:40:00Z'))).toBe(Date.parse('2026-12-20T12:00:00Z'))
  })
})
