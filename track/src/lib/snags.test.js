import { describe, it, expect } from 'vitest'
import { snagDue, dueLabel, sortSnags, snagSummary, addDays } from './snags'

const T = '2026-11-28'
const s = (o) => ({ id: Math.random(), title: 'x', deadline: null, done_at: null, created_at: '2026-11-01T00:00:00Z', ...o })

describe('snags', () => {
  it('reads the deadline against today', () => {
    expect(snagDue(s({ deadline: '2026-11-25' }), T)).toEqual({ state: 'overdue', days: 3 })
    expect(snagDue(s({ deadline: T }), T).state).toBe('today')
    expect(snagDue(s({ deadline: '2026-11-30' }), T)).toEqual({ state: 'soon', days: 2 })
    expect(snagDue(s({ deadline: '2026-12-10' }), T).state).toBe('later')
    expect(snagDue(s({}), T).state).toBe('none')
    expect(snagDue(s({ deadline: '2026-11-01', done_at: '2026-11-02T00:00:00Z' }), T).state).toBe('done')
    expect(dueLabel(s({ deadline: '2026-11-27' }), T)).toMatch(/^Overdue 1 day ·/)
    expect(dueLabel(s({ deadline: '2026-11-29' }), T)).toBe('Due tomorrow')
  })
  it('sorts open by deadline (none last), then done', () => {
    const list = [s({ id: 'none' }), s({ id: 'late', deadline: '2026-12-09' }), s({ id: 'done', done_at: '2026-11-20T00:00:00Z' }), s({ id: 'soon', deadline: '2026-11-29' })]
    expect(sortSnags(list).map((x) => x.id)).toEqual(['soon', 'late', 'none', 'done'])
  })
  it('summarises and adds days across months', () => {
    expect(snagSummary([s({ deadline: '2026-11-01' }), s({ deadline: T }), s({ done_at: 'x' })], T)).toEqual({ open: 2, overdue: 1, dueToday: 1, done: 1 })
    expect(addDays('2026-11-28', 7)).toBe('2026-12-05')
  })
})
