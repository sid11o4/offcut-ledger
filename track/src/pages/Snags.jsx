import { useEffect, useMemo, useState } from 'react'
import { useAuth } from '../lib/auth'
import { Empty, Field, Loading, Modal, useAction } from '../components/ui'
import { localDateKey } from '../lib/progress'
import { listSnags, addSnag, updateSnag, deleteSnag } from '../lib/api'
import { addDays, dueLabel, snagDue, snagSummary, snagWhere, sortSnags } from '../lib/snags'

const TONE = { overdue: 'pill-bad', today: 'pill-warn', soon: 'pill-warn', later: '', none: '', done: '' }

export default function Snags({ project, data, isAdmin }) {
  const { user } = useAuth()
  const act = useAction()
  const { plan } = data
  const [snags, setSnags] = useState(null)
  const [editing, setEditing] = useState(null) // {} for new, or a snag
  const [room, setRoom] = useState('')
  const [showDone, setShowDone] = useState(false)
  const today = localDateKey()

  const load = async () => { try { setSnags(await listSnags(project.id)) } catch { setSnags([]) } }
  useEffect(() => { if (project) { setSnags(null); load() } }, [project?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const shown = useMemo(() => {
    const list = (snags || []).filter((s) => !room || (s.room_id || plan.items.find((i) => i.id === s.boq_item_id)?.roomId) === room)
    return sortSnags(list)
  }, [snags, room, plan])

  if (!project) return <Empty>Select a project.</Empty>
  if (snags === null) return <Loading />

  const sum = snagSummary(snags, today)
  const open = shown.filter((s) => !s.done_at)
  const done = shown.filter((s) => s.done_at)

  // Optimistic tick, rolled back if the save fails.
  async function toggle(s) {
    const patch = s.done_at ? { done_at: null, done_by: null } : { done_at: new Date().toISOString(), done_by: user.id }
    setSnags((xs) => xs.map((x) => (x.id === s.id ? { ...x, ...patch } : x)))
    if (!await act(() => updateSnag(s.id, patch), s.done_at ? 'Reopened' : 'Snag closed')) load()
  }

  return (
    <div className="stack">
      <div className="row">
        <h1>Snags</h1>
        <span className="muted">
          <b className="tnum" style={{ color: 'var(--ink-950)' }}>{sum.open}</b> open
          {sum.overdue > 0 && <> · <b className="tnum" style={{ color: 'var(--bad)' }}>{sum.overdue}</b> overdue</>}
          {sum.dueToday > 0 && <> · <b className="tnum">{sum.dueToday}</b> due today</>}
          {sum.done > 0 && <> · {sum.done} closed</>}
        </span>
        <span className="spacer" />
        <button className="btn btn-primary" onClick={() => setEditing({})}>Add snag</button>
      </div>

      {plan.rooms.length > 1 && snags.length > 0 && (
        <select className="input" style={{ maxWidth: 260 }} aria-label="Filter by room" value={room} onChange={(e) => setRoom(e.target.value)}>
          <option value="">All rooms</option>
          {plan.rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
      )}

      <section className="card">
        {!open.length ? <Empty>{snags.length ? 'No open snags here.' : 'No snags yet. Add the things to fix before handover, each with a deadline.'}</Empty> : (
          <div className="list">{open.map((s) => <SnagRow key={s.id} s={s} plan={plan} today={today} onToggle={toggle} onEdit={setEditing} />)}</div>
        )}
      </section>

      {done.length > 0 && (
        <section className="card">
          <button className="card-head snag-fold" onClick={() => setShowDone((v) => !v)} aria-expanded={showDone}>
            <h2>Closed</h2><span className="pill">{done.length}</span><span className="spacer" /><span className="muted small">{showDone ? 'Hide' : 'Show'}</span>
          </button>
          {showDone && <div className="list">{done.map((s) => <SnagRow key={s.id} s={s} plan={plan} today={today} onToggle={toggle} onEdit={setEditing} />)}</div>}
        </section>
      )}

      {editing && <SnagForm project={project} plan={plan} snag={editing} defaultRoom={room} canDelete={(s) => s.created_by === user.id || isAdmin}
        onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load() }} />}
    </div>
  )
}

function SnagRow({ s, plan, today, onToggle, onEdit }) {
  const where = snagWhere(s, plan)
  const due = snagDue(s, today)
  const closed = s.done_at && new Date(s.done_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
  return (
    <div className={`snag${s.done_at ? ' is-done' : ''}`}>
      <label className="snag-check">
        <input type="checkbox" checked={Boolean(s.done_at)} onChange={() => onToggle(s)} aria-label={`${s.done_at ? 'Reopen' : 'Close'} ${s.title}`} />
      </label>
      <button className="snag-body" onClick={() => onEdit(s)}>
        <b className="snag-title">{s.title}</b>
        <span className="snag-meta">
          {(where.item || where.room) && <span className="muted small">{[where.item, where.room].filter(Boolean).join(' · ')}</span>}
          {s.done_at
            ? <span className="pill pill-ok">Closed {closed}</span>
            : <span className={`pill ${TONE[due.state]}`}>{dueLabel(s, today)}</span>}
        </span>
      </button>
    </div>
  )
}

function SnagForm({ project, plan, snag, defaultRoom, canDelete, onClose, onSaved }) {
  const { user } = useAuth()
  const act = useAction()
  const isNew = !snag.id
  const startRoom = snag.room_id || plan.items.find((i) => i.id === snag.boq_item_id)?.roomId || defaultRoom || ''
  const [title, setTitle] = useState(snag.title || '')
  const [roomId, setRoomId] = useState(startRoom)
  const [itemId, setItemId] = useState(snag.boq_item_id || '')
  const [deadline, setDeadline] = useState(snag.deadline || '')
  const today = localDateKey()
  const items = plan.items.filter((i) => i.roomId === roomId)

  async function save(e) {
    e.preventDefault()
    const row = { title: title.trim(), room_id: roomId || null, boq_item_id: itemId || null, deadline: deadline || null }
    if (!row.title) return
    if (await act(() => (isNew ? addSnag({ ...row, project_id: project.id, created_by: user.id }) : updateSnag(snag.id, row)), isNew ? 'Snag added' : 'Saved')) onSaved()
  }

  return (
    <Modal title={isNew ? 'Add snag' : 'Edit snag'} onClose={onClose}>
      <form className="stack" onSubmit={save}>
        <Field label="What needs fixing"><input className="input" required autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Shutter gap uneven on left door" /></Field>
        <div className="grid grid-2" style={{ gap: 12 }}>
          <Field label="Room"><select className="input" value={roomId} onChange={(e) => { setRoomId(e.target.value); setItemId('') }}>
            <option value="">Not room-specific</option>
            {plan.rooms.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select></Field>
          <Field label="Component"><select className="input" value={itemId} onChange={(e) => setItemId(e.target.value)} disabled={!items.length}>
            <option value="">{roomId ? 'Whole room' : '—'}</option>
            {items.map((i) => <option key={i.id} value={i.id}>{i.title}</option>)}
          </select></Field>
        </div>
        <Field label="Deadline">
          <input className="input" type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
        </Field>
        <div className="row" style={{ marginTop: 8 }}>
          {[['Tomorrow', 1], ['3 days', 3], ['1 week', 7], ['2 weeks', 14]].map(([l, n]) => (
            <button type="button" key={l} className="btn btn-sm" aria-pressed={deadline === addDays(today, n)} onClick={() => setDeadline(addDays(today, n))}>{l}</button>
          ))}
          {deadline && <button type="button" className="btn btn-sm" onClick={() => setDeadline('')}>No deadline</button>}
        </div>
        <div className="row">
          <button className="btn btn-primary">{isNew ? 'Add snag' : 'Save'}</button>
          <span className="spacer" />
          {!isNew && canDelete(snag) && <button type="button" className="btn btn-danger" onClick={async () => { if (confirm(`Delete "${snag.title}"?`) && await act(() => deleteSnag(snag.id), 'Snag deleted')) onSaved() }}>Delete</button>}
        </div>
      </form>
    </Modal>
  )
}
