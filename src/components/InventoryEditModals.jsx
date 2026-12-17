import { useState } from 'react'
import { createPortal } from 'react-dom'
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

function Shell({ title, hint, children, onSubmit, saving, confirmLabel, danger, onClose, wide }) {
  // Rendered into the page body so a dialog opened from inside another dialog is not a form inside a form.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form onSubmit={(e) => { e.stopPropagation(); onSubmit(e) }} className={`card p-5 w-full ${wide ? 'max-w-2xl' : 'max-w-md'} space-y-3 max-h-[90vh] overflow-y-auto`}>
        <div className="text-sm font-semibold text-ink-950">{title}</div>
        {hint && <p className="text-xs text-ink-500">{hint}</p>}
        {children}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-secondary" onClick={() => onClose()}>Cancel</button>
          <button type="submit" disabled={saving} className={danger ? 'btn-primary bg-bad' : 'btn-primary'}>{saving ? 'Working…' : confirmLabel}</button>
        </div>
      </form>
    </div>,
    document.body,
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


// Every entry behind the stock of an item at a place, each with a button to edit it: composite runs (what was made,
// how many, which day), and manual stock entries. Entries that belong to a bill, a transfer or a job-work entry
// are changed where they were made, and say so.
function SourceEntries({ item, locationId, composites }) {
  const [editRun, setEditRun] = useState(null)
  const [delRun, setDelRun] = useState(null)
  const [editTxn, setEditTxn] = useState(null)
  const [delTxn, setDelTxn] = useState(null)
  const q = useQuery({
    queryKey: ['stock_source_entries', item.id, locationId],
    queryFn: async () => {
      const [runs, txns] = await Promise.all([
        supabase.from('composite_runs').select('id, item_id, quantity, run_date, txn_ids').eq('item_id', item.id).eq('status', 'active').order('run_date', { ascending: false }),
        supabase.from('inventory_transactions').select('id, txn_type, quantity, unit_cost, total_cost, txn_date, reference_type, reference_id, notes, reversed_by')
          .eq('item_id', item.id).eq('location_id', locationId).is('reversed_by', null).order('txn_date', { ascending: false }).order('created_at', { ascending: false }).limit(60),
      ])
      if (runs.error) throw runs.error
      if (txns.error) throw txns.error
      const inRun = new Set((runs.data || []).flatMap((r) => r.txn_ids || []))
      const entries = (txns.data || []).filter((t) => !inRun.has(t.id) && !(t.txn_type === 'adjustment' && t.reference_id && /^Reversal/.test(t.notes || '')))
      return { runs: runs.data || [], entries }
    },
  })
  const where = (t) => (t.reference_type === 'supplier_bill' ? 'Change it on the supplier bill'
    : t.reference_type === 'internal_order' ? 'Change it on the job-work entry'
    : (t.txn_type === 'transfer_in' || t.txn_type === 'transfer_out') ? 'Cancel the transfer under Recent transfers' : null)
  const runs = q.data?.runs || []
  const entries = q.data?.entries || []
  return (
    <div className="border border-ink-100 rounded-md">
      <div className="px-3 py-1.5 text-xs font-medium text-ink-600 bg-ink-50 rounded-t-md">Entries behind this stock</div>
      {q.isLoading ? <p className="p-3 text-sm text-ink-500">Loading…</p> : !runs.length && !entries.length ? <p className="p-3 text-sm text-ink-500">No entries here.</p> : (
        <ul className="divide-y divide-ink-100 max-h-64 overflow-y-auto">
          {runs.map((r) => (
            <li key={r.id} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              <span className="flex-1">Made <b className="tnum">{Number(r.quantity)}</b> <span className="text-ink-500">· {r.run_date} · composite run</span></span>
              <button type="button" className="btn-ghost text-xs px-2" onClick={() => setEditRun(r)}>Edit</button>
              <button type="button" className="btn-ghost text-xs px-2 text-bad" onClick={() => setDelRun(r)}>Delete</button>
            </li>
          ))}
          {entries.map((t) => (
            <li key={t.id} className="flex items-center gap-2 px-3 py-1.5 text-sm">
              <span className="flex-1">
                <span className="capitalize">{String(t.txn_type).replace('_', ' ')}</span> <b className="tnum">{Number(t.quantity) > 0 ? '+' : ''}{Number(t.quantity)}</b>
                <span className="text-ink-500"> · {t.txn_date} · @ {Number(t.unit_cost).toFixed(2)}</span>
                {t.notes && <span className="block text-xs text-ink-400 truncate">{t.notes}</span>}
              </span>
              {where(t) ? <span className="text-xs text-ink-400 max-w-[11rem] text-right">{where(t)}</span> : <>
                <button type="button" className="btn-ghost text-xs px-2" onClick={() => setEditTxn(t)}>Edit</button>
                <button type="button" className="btn-ghost text-xs px-2 text-bad" onClick={() => setDelTxn(t)}>Reverse</button>
              </>}
            </li>
          ))}
        </ul>
      )}
      {editRun && <CompositeRunEditModal run={editRun} composites={composites} onClose={() => setEditRun(null)} />}
      {delRun && <DeleteModal title={`Delete ${item.name} × ${Number(delRun.quantity)}`} hint="Taken back as if never made: boards and skins return, pasting job work and its billing are removed." rpc="delete_composite_run" args={{ p_run: delRun.id }} successMessage="Composite run deleted everywhere." onClose={() => setDelRun(null)} />}
      {editTxn && <TxnEditModal txn={{ ...editTxn, inventory_items: { name: item.name } }} onClose={() => setEditTxn(null)} />}
      {delTxn && <DeleteModal title="Reverse this entry" hint="It stays in the record, marked reversed, and stock and value move back." confirmLabel="Reverse" rpc="reverse_inventory_transaction" args={{ p_txn_id: delTxn.id }} successMessage="Entry reversed." onClose={() => setDelTxn(null)} />}
    </div>
  )
}

// Correct how many of an item are held at a place (the company pool or a project), after looking at the entries that
// make it up. The difference is recorded as an adjustment with the reason, so stock, value and reports move together.
export function StockQtyModal({ item, locationId, current, composites = [], onClose }) {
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
    <Shell wide title={`Quantity: ${item.name}`}
      hint="Fix the entry that is wrong with its Edit button, or correct the total count below if it is simply off."
      onSubmit={submit} saving={saving} confirmLabel="Save count" onClose={onClose}>
      <SourceEntries item={item} locationId={locationId} composites={composites} />
      <Field label={`Or set the total count (now ${Number(current)})`}><Input type="number" min="0" step="any" value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value })} /></Field>
      <ReasonField value={f.reason} onChange={(v) => setF({ ...f, reason: v })} placeholder="e.g. physical count showed 12" />
    </Shell>
  )
}
