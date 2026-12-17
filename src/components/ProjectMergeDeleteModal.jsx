import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { supabase } from '../lib/supabaseClient'
import { useToast } from './Toast'
import { Field, Input, Select } from './ui'

// Merge a mistaken project into the right one, or delete a project that has nothing recorded. Both ask for a
// reason, and the database moves or removes everything linked to the project in one step.
export default function ProjectMergeDeleteModal({ mode, project, projects, onClose }) {
  const toast = useToast()
  const qc = useQueryClient()
  const [into, setInto] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const isMerge = mode === 'merge'
  const others = (projects || []).filter((p) => p.id !== project.id)

  async function submit(e) {
    e.preventDefault()
    if (!reason.trim()) return toast.error('Give a reason.')
    if (isMerge && !into) return toast.error('Pick the project to merge into.')
    setSaving(true)
    const { data, error } = isMerge
      ? await supabase.rpc('merge_design_projects', { p_from: project.id, p_into: into, p_reason: reason })
      : await supabase.rpc('delete_design_project', { p_id: project.id, p_reason: reason })
    setSaving(false)
    if (error) return toast.error(error.message)
    toast.success(isMerge ? `"${project.name}" merged. Everything on it now sits on the other project.` : `"${project.name}" deleted.`)
    qc.invalidateQueries() // the project is gone from every list, report and picker
    onClose(data)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form onSubmit={submit} className="card p-5 w-full max-w-md space-y-3">
        <div className="text-sm font-semibold text-ink-950">{isMerge ? `Merge "${project.name}" into another project` : `Delete "${project.name}"`}</div>
        <p className="text-xs text-ink-500">
          {isMerge
            ? 'Its bills, bill lines, expenses, labour, past costs, stock and stock history, quotations, collections and Track link all move to the project you pick, then this project is removed. Use it for a project that was split by mistake.'
            : 'Only a project with no approved bills, expenses, labour, stock or stock history can be deleted; unapproved scans pointing at it go back to company level. If it has records, merge it instead.'}
        </p>
        {isMerge && (
          <Field label="Merge into">
            <Select value={into} onChange={(e) => setInto(e.target.value)}>
              <option value="">Pick the correct project…</option>
              {others.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </Field>
        )}
        <Field label="Reason (kept in the log)"><Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={isMerge ? 'e.g. same project, name typed two ways' : 'e.g. created by mistake from a scan'} /></Field>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-secondary" onClick={() => onClose()}>Cancel</button>
          <button type="submit" disabled={saving} className={isMerge ? 'btn-primary' : 'btn-primary bg-bad'}>{saving ? 'Working…' : isMerge ? 'Merge' : 'Delete project'}</button>
        </div>
      </form>
    </div>
  )
}
