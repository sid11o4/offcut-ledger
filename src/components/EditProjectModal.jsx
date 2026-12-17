import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { supabase } from '../lib/supabaseClient'
import { useToast } from './Toast'
import { useClients } from '../lib/queries'
import { Field, Input, Select, LoadingBlock } from './ui'

const STATUSES = ['draft', 'active', 'on_hold', 'completed', 'closed', 'cancelled']

// Edit a Design Build project's name and details. The factory project it is linked to follows the new name and code.
export default function EditProjectModal({ projectId, onClose }) {
  const q = useQuery({
    queryKey: ['design_project_edit', projectId],
    queryFn: async () => { const { data, error } = await supabase.from('design_projects').select('*').eq('id', projectId).single(); if (error) throw error; return data },
  })
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      {q.isLoading ? <div className="card p-5"><LoadingBlock /></div> : <Form project={q.data} onClose={onClose} />}
    </div>,
    document.body,
  )
}

function Form({ project, onClose }) {
  const toast = useToast()
  const qc = useQueryClient()
  const clientsQ = useClients()
  const [f, setF] = useState({
    code: project.code || '', name: project.name || '', client_id: project.client_id || '', status: project.status || 'active',
    start_date: project.start_date || '', expected: project.expected_completion_date || '', budget: project.budget ?? '', notes: project.notes || '',
  })
  const [saving, setSaving] = useState(false)
  async function submit(e) {
    e.preventDefault()
    if (!f.name.trim()) return toast.error('Enter a project name.')
    setSaving(true)
    const { error } = await supabase.rpc('update_design_project', {
      p_id: project.id, p_code: f.code, p_name: f.name, p_client: f.client_id || null, p_status: f.status,
      p_start: f.start_date || null, p_expected: f.expected || null, p_budget: f.budget === '' ? null : Number(f.budget), p_notes: f.notes,
    })
    setSaving(false)
    if (error) return toast.error(error.message)
    toast.success('Project updated everywhere.')
    qc.invalidateQueries()
    onClose(true)
  }
  return (
    <form onSubmit={submit} className="card p-5 w-full max-w-lg space-y-3 max-h-[90vh] overflow-y-auto">
      <div className="text-sm font-semibold text-ink-950">Edit project</div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Code"><Input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} /></Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Client">
          <Select value={f.client_id} onChange={(e) => setF({ ...f, client_id: e.target.value })}>
            <option value="">—</option>
            {(clientsQ.data || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
        <Field label="Status">
          <Select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
            {STATUSES.map((s) => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
          </Select>
        </Field>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Start date"><Input type="date" value={f.start_date} onChange={(e) => setF({ ...f, start_date: e.target.value })} /></Field>
        <Field label="Expected completion"><Input type="date" value={f.expected} onChange={(e) => setF({ ...f, expected: e.target.value })} /></Field>
        <Field label="Budget / estimate"><Input type="number" min="0" step="any" value={f.budget} onChange={(e) => setF({ ...f, budget: e.target.value })} /></Field>
      </div>
      <Field label="Notes"><Input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></Field>
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" className="btn-secondary" onClick={() => onClose()}>Cancel</button>
        <button type="submit" disabled={saving} className="btn-primary">{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  )
}
