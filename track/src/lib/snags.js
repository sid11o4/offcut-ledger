// Snag list: things to fix before handover, each ticked off when done, with an optional deadline.
import { localDateKey } from './progress'

const DAY = 86400000
const dayDiff = (from, to) => Math.round((new Date(to + 'T00:00:00') - new Date(from + 'T00:00:00')) / DAY)

// Where a snag stands against its deadline. today is a local "YYYY-MM-DD".
export function snagDue(snag, today = localDateKey()) {
  if (snag.done_at) return { state: 'done', days: null }
  if (!snag.deadline) return { state: 'none', days: null }
  const days = dayDiff(today, snag.deadline)
  if (days < 0) return { state: 'overdue', days: -days }
  if (days === 0) return { state: 'today', days: 0 }
  return { state: days <= 3 ? 'soon' : 'later', days }
}

export function dueLabel(snag, today = localDateKey()) {
  const d = snagDue(snag, today)
  const date = snag.deadline ? new Date(snag.deadline + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : ''
  if (d.state === 'overdue') return `Overdue ${d.days} day${d.days > 1 ? 's' : ''} · ${date}`
  if (d.state === 'today') return 'Due today'
  if (d.state === 'soon' || d.state === 'later') return d.days === 1 ? 'Due tomorrow' : `Due ${date}`
  if (d.state === 'done') return date ? `Deadline was ${date}` : ''
  return 'No deadline'
}

// Open first, earliest deadline first (no deadline last); done after, latest closed first.
export function sortSnags(list) {
  return [...list].sort((a, b) => {
    if (!a.done_at !== !b.done_at) return a.done_at ? 1 : -1
    if (a.done_at) return b.done_at.localeCompare(a.done_at)
    if ((a.deadline || '') !== (b.deadline || '')) return !a.deadline ? 1 : !b.deadline ? -1 : a.deadline.localeCompare(b.deadline)
    return a.created_at.localeCompare(b.created_at)
  })
}

// Room and component names for a snag, from the plan.
export function snagWhere(snag, plan) {
  const item = snag.boq_item_id && plan.items.find((i) => i.id === snag.boq_item_id)
  const roomId = snag.room_id || item?.roomId
  const room = roomId && plan.rooms.find((r) => r.id === roomId)
  return { item: item ? item.title.trim() : '', room: room ? room.name : '' }
}

export function snagSummary(list, today = localDateKey()) {
  const open = list.filter((s) => !s.done_at)
  return {
    open: open.length,
    overdue: open.filter((s) => snagDue(s, today).state === 'overdue').length,
    dueToday: open.filter((s) => snagDue(s, today).state === 'today').length,
    done: list.length - open.length,
  }
}

export const addDays = (date, n) => localDateKey(new Date(new Date(date + 'T00:00:00').getTime() + n * DAY))
