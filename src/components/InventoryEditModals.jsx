import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { supabase } from '../lib/supabaseClient'
import { useToast } from './Toast'
import { Field, Input, Select } from './ui'
import { useUnits } from '../lib/queries'

const CATEGORIES = ['Raw Boards', 'Skins', 'Edgeband', 'Hardware', 'Others']

// Everything linked to a stock item or entry is changed in the database in one step, so after any change every
// screen is refreshed rather than only the one the change was made on.
function useDone(onClose) {
  const qc = useQueryClient()
  return (msg, toast) => { toast.success(msg); qc.invalidateQueries(); onClose(true) }
}

function Shell({ title, hint, children, onSubmit, saving, confirmLabel, danger, onClose }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form onSubmit={onSubmit} className="card p-5 w-full max-w-md space-y-3 max-h-[90vh] overflow-y-auto">
        <div className="text-sm font-semibold text-ink-950">{title}</div>
        {hint && <p className="text-xs text-ink-500">{hint}</p>}
        {children}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-secondary" onClick={() => onClose()}>Cancel</button>
          <button type="submit" disabled={saving} className={danger ? 'btn-primary bg-bad' : 'btn-primary'}>{saving ? 'Working…' : confirmLabel}</button>
        </div>
      </form>
    </div>
  )
}

const ReasonField = ({ value, onChange, placeholder }) => (
  <Field label="Reason (kept in the record)"><Input value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder || 'e.g. typed the wrong quantity'} /></Field>
)

export function ItemEditModal({ item, onClose }) {
  const toast = useToast()
  const done = useDone(onClose)
  const unitsQ = useUnits()
  const [f, setF] = useState({ name: item.name || '', unit_id: item.unit_id || '', category: item.category || 'Others', rate: item.default_rate ?? '', reason: '' })
  const [saving, setSaving] = useState(false)
  async function submit(e) {
    e.preventDefault()
    if (!f.reason.trim()) return toast.error('Give a reason.')
    setSaving(true)
    const { error } = await supabase.rpc('update_inventory_item', {
      p_item: item.id, p_name: f.name, p_unit_id: f.unit_id || null, p_category: item.is_composite ? null : f.category,
      p_default_rate: f.rate === '' ? null : Number(f.rate), p_reason: f.reason,
    })
    setSaving(false)
    if (error) return toast.error(error.message)
    done('Item updated everywhere.', toast)
  }
  return (
    <Shell title={`Edit ${item.name}`} hint="The change shows on every bill, stock list, report and composite that uses this item." onSubmit={submit} saving={saving} confirmLabel="Save" onClose={onClose}>
      <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Unit">
          <Select value={f.unit_id} onChange={(e) => setF({ ...f, unit_id: e.target.value })}>
            {(unitsQ.data || []).filter((u) => u.inventory_unit !== false).map((u) => <option key={u.id} value={u.id}>{u.code}</option>)}
          </Select>
        </Field>
        {!item.is_composite && (
          <Field label="Category">
            <Select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>
              {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </Select>
          </Field>
        )}
      </div>
      <Field label="Default rate"><Input type="number" min="0" step="any" value={f.rate} onChange={(e) => setF({ ...f, rate: e.target.value })} /></Field>
      <ReasonField value={f.reason} onChange={(v) => setF({ ...f, reason: v })} placeholder="e.g. name was misspelled" />
    </Shell>
  )
}

// Delete an item, a composite material, a composite run or a job-work entry: asks for the reason, then calls the RPC.
export function DeleteModal({ title, hint, rpc, args, successMessage, confirmLabel = 'Delete', onClose }) {
  const toast = useToast()
  const done = useDone(onClose)
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  async function submit(e) {
    e.preventDefault()
    if (!reason.trim()) return toast.error('Give a reason.')
    setSaving(true)
    const { error } = await supabase.rpc(rpc, { ...args, p_reason: reason })
    setSaving(false)
    if (error) return toast.error(error.message)
    done(successMessage, toast)
  }
  return (
    <Shell title={title} hint={hint} onSubmit={submit} saving={saving} confirmLabel={confirmLabel} danger onClose={onClose}>
      <ReasonField value={reason} onChange={setReason} placeholder="e.g. entered by mistake" />
    </Shell>
  )
}

export function TxnEditModal({ txn, onClose }) {
  const toast = useToast()
  const done = useDone(onClose)
  const [f, setF] = useState({ quantity: Math.abs(Number(txn.quantity)), unit_cost: Number(txn.unit_cost) || 0, date: txn.txn_date, reason: '' })
  const [saving, setSaving] = useState(false)
  async function submit(e) {
    e.preventDefault()
    if (!f.reason.trim()) return toast.error('Give a reason.')
    setSaving(true)
    const { error } = await supabase.rpc('edit_inventory_transaction', { p_txn: txn.id, p_quantity: Number(f.quantity), p_unit_cost: Number(f.unit_cost), p_date: f.date, p_reason: f.reason })
    setSaving(false)
    if (error) return toast.error(error.message)
    done('Entry corrected. Stock and value now read as if it was always this way.', toast)
  }
  return (
    <Shell title={`Edit entry: ${txn.inventory_items?.name || 'stock entry'}`} hint="The old entry is taken back and the corrected one recorded in the same step." onSubmit={submit} saving={saving} confirmLabel="Save" onClose={onClose}>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Quantity"><Input type="number" min="0" step="any" value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} /></Field>
        <Field label="Unit cost"><Input type="number" min="0" step="any" value={f.unit_cost} onChange={(e) => setF({ ...f, unit_cost: e.target.value })} /></Field>
        <Field label="Date"><Input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
      </div>
      <ReasonField value={f.reason} onChange={(v) => setF({ ...f, reason: v })} />
    </Shell>
  )
}

export function CompositeRunEditModal({ run, composites, onClose }) {
  const toast = useToast()
  const done = useDone(onClose)
  const [f, setF] = useState({ item: run.item_id, quantity: run.quantity, date: run.run_date, reason: '' })
  const [saving, setSaving] = useState(false)
  async function submit(e) {
    e.preventDefault()
    if (!f.reason.trim()) return toast.error('Give a reason.')
    setSaving(true)
    const { error } = await supabase.rpc('edit_composite_run', { p_run: run.id, p_item: f.item, p_quantity: Number(f.quantity), p_date: f.date, p_reason: f.reason })
    setSaving(false)
    if (error) return toast.error(error.message)
    done('Composite run corrected everywhere (stock, job work and billing).', toast)
  }
  return (
    <Shell title="Edit composite made" hint="The old run is taken back (boards and skins return to stock, the pasting job work and its billing are removed) and the corrected run recorded." onSubmit={submit} saving={saving} confirmLabel="Save" onClose={onClose}>
      <Field label="Composite">
        <Select value={f.item} onChange={(e) => setF({ ...f, item: e.target.value })}>
          {composites.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Quantity"><Input type="number" min="0" step="any" value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} /></Field>
        <Field label="Date"><Input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
      </div>
      <ReasonField value={f.reason} onChange={(v) => setF({ ...f, reason: v })} />
    </Shell>
  )
}

// Recent composite production, with edit and delete. Used on the Daily Log and in Company Inventory.
export function CompositeRunsList({ composites, canOperate }) {
  const [editing, setEditing] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const runsQ = useQuery({
    queryKey: ['composite_runs'],
    queryFn: async () => {
      const { data, error } = await supabase.from('composite_runs').select('id, item_id, quantity, run_date, created_at, inventory_items(name)')
        .eq('status', 'active').order('run_date', { ascending: false }).order('created_at', { ascending: false }).limit(30)
      if (error) throw error
      return data || []
    },
  })
  const runs = runsQ.data || []
  if (!runs.length) return null
  return (
    <div className="mt-4">
      <div className="text-xs font-medium text-ink-600 mb-1">Composites made recently</div>
      <ul className="divide-y divide-ink-100">
        {runs.map((r) => (
          <li key={r.id} className="flex items-center gap-3 py-1.5 text-sm">
            <span className="flex-1">{r.inventory_items?.name} <span className="text-ink-500 tnum">× {Number(r.quantity)}</span></span>
            <span className="text-xs text-ink-500">{r.run_date}</span>
            {canOperate && <>
              <button type="button" className="btn-ghost text-xs px-2" onClick={() => setEditing(r)}>Edit</button>
              <button type="button" className="btn-ghost text-xs px-2 text-bad" onClick={() => setDeleting(r)}>Delete</button>
            </>}
          </li>
        ))}
      </ul>
      {editing && <CompositeRunEditModal run={editing} composites={composites} onClose={() => setEditing(null)} />}
      {deleting && (
        <DeleteModal
          title={`Delete ${deleting.inventory_items?.name} × ${Number(deleting.quantity)}`}
          hint="It is taken back as if it was never made: the composite leaves stock, the boards and skins return, and the pasting job work and its billing are removed."
          rpc="delete_composite_run" args={{ p_run: deleting.id }} successMessage="Composite run deleted everywhere."
          onClose={() => setDeleting(null)}
        />
      )}
    </div>
  )
}


// Correct how many of an item are held at a place (the company pool or a project). The difference is recorded
// as an adjustment with the reason, so stock, value and reports all move together.
export function StockQtyModal({ item, locationId, current, onClose }) {
  const toast = useToast()
  const done = useDone(onClose)
  const [f, setF] = useState({ quantity: Number(current), reason: '' })
  const [saving, setSaving] = useState(false)
  async function submit(e) {
    e.preventDefault()
    if (!f.reason.trim()) return toast.error('Give a reason.')
    setSaving(true)
    const { error } = await supabase.rpc('set_stock_quantity', { p_item: item.id, p_location: locationId, p_new_quantity: Number(f.quantity), p_reason: f.reason })
    setSaving(false)
    if (error) return toast.error(error.message)
    done('Quantity corrected everywhere.', toast)
  }
  return (
    <Shell title={`Edit quantity: ${item.name}`}
      hint={item.is_composite
        ? 'Corrects how many are in stock. It does not change the boards, skins or pasting billing behind them: to change what was made, edit it under Composites made.'
        : 'Corrects how many are in stock. The difference is recorded as an adjustment at the current average cost.'}
      onSubmit={submit} saving={saving} confirmLabel="Save" onClose={onClose}>
      <Field label={`Quantity in stock (now ${Number(current)})`}><Input type="number" min="0" step="any" autoFocus value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} /></Field>
      <ReasonField value={f.reason} onChange={(v) => setF({ ...f, reason: v })} placeholder="e.g. physical count showed 12" />
    </Shell>
  )
}
