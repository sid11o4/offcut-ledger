// Reads a photographed "Bill / Payment Slip" and extracts its fields with Claude Haiku 5.5,
// using forced tool output so the result has a fixed shape. It ONLY writes a supplier_bills row
// in 'pending_review' plus its line items and payment allocations, for a human to audit, correct
// and approve from the Bill Audit Queue. Nothing here ever calls approve_supplier_bill() -- the
// calculation/GST/inventory-posting logic in that RPC is completely untouched by a scan.
//
// Also does the AI material/supplier correlation the spec calls for: a supplier or inventory
// item name read off the slip is matched against the known list, with a confidence score.
// >=95% confidence auto-applies the match (still logged to material_match_suggestions, so the
// decision stays visible and reversible); anything less is left for the auditor to confirm.
//
// Requires the ANTHROPIC_API_KEY secret (Supabase dashboard -> Edge Functions -> Secrets).
//
// POST body: { bill_id, kind? }
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { encodeBase64 } from 'jsr:@std/encoding@1/base64'

const MODEL = 'claude-haiku-5-5'
// Only Haiku-class models are allowed for scanning; anything larger is rejected at runtime.
const ALLOWED_MODELS = new Set(['claude-haiku-5-5'])
if (!ALLOWED_MODELS.has(MODEL)) throw new Error(`Model ${MODEL} is not allowed for bill scanning`)

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })
}

// Material lines take raw_boards, skins, edgeband, adhesives, hardware or other (Others); freight is
// transport and anything else is miscellaneous. Labour lines take factory_labour, site_labour or employee_salary.
const COST_HEADS = [
  'raw_boards', 'skins', 'edgeband', 'adhesives', 'hardware', 'other', 'transport', 'miscellaneous',
  'factory_labour', 'site_labour', 'employee_salary',
]

const EXTRACT_SCHEMA = {
  type: 'object',
  properties: {
    document_type: {
      type: 'string', enum: ['formgrid_slip', 'vendor_bill'],
      description: 'What this document is. formgrid_slip: a FORMGRID "Bill / Payment Slip" (FORMGRID letterhead, Type of Expense and Cost Head checkboxes, Payment Details). vendor_bill: any other supplier\'s own bill or invoice, in its own layout.',
    },
    bill_number: { type: ['string', 'null'], description: 'The handwritten/printed "Bill No." field.' },
    bill_number_confidence: { type: 'number', description: '0-1 confidence in the bill number reading.' },
    bill_date: { type: ['string', 'null'], description: 'The date field, as an ISO YYYY-MM-DD date.' },
    bill_date_confidence: { type: 'number' },
    supplier_text: { type: ['string', 'null'], description: 'The supplier name exactly as written.' },
    supplier_match: { type: ['string', 'null'], description: 'The EXACT name (character-for-character) from the known supplier list, only if confident this is the same supplier. Otherwise null.' },
    supplier_confidence: { type: 'number', description: '0-1 confidence that supplier_match is correct (0 if supplier_match is null).' },
    supplier_gstin: { type: ['string', 'null'], description: 'The supplier\'s GSTIN if printed on the slip, exactly as written. Null if absent.' },
    supplier_phone: { type: ['string', 'null'], description: 'The supplier\'s phone number if printed on the slip. Null if absent.' },
    supplier_address: { type: ['string', 'null'], description: 'The supplier\'s address if printed on the slip. Null if absent.' },
    project_text: { type: ['string', 'null'], description: 'The Project Name/Code field exactly as written.' },
    project_match: { type: ['string', 'null'], description: 'The EXACT name (character-for-character) from the known Design Build project list, only if confident. Otherwise null.' },
    project_confidence: { type: 'number' },
    expense_nature: { type: 'string', enum: ['material', 'labour', 'both'], description: 'Which "Type of Expense" box(es) are ticked.' },
    cost_heads: {
      type: 'array', items: { type: 'string', enum: COST_HEADS },
      description: 'Every "Cost Head" box that is ticked, mapped to these keys: Factory Labour=factory_labour, Site Labour=site_labour, Raw Boards=raw_boards, Laminate and Veneer=skins, Employee Salary=employee_salary, Factory Consumables=other, Fevicol/Adhesives=adhesives, Other=other.',
    },
    line_items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'The Description of Goods/Services, verbatim.' },
          item_type: { type: 'string', enum: ['material', 'labour'] },
          unit_text: { type: ['string', 'null'] },
          quantity: { type: 'number' },
          rate_inclusive: { type: 'number', description: 'The rate for this line exactly as printed in the rate column (before any line discount). See rate_includes_gst.' },
          rate_includes_gst: { type: 'boolean', description: 'true if the printed rate already includes GST (MRP / inclusive); false if the document adds tax separately at the bottom (IGST/CGST/SGST) so the printed rate is before tax. FORMGRID slips are always true.' },
          discount_percent: { type: ['number', 'null'], description: 'The line discount percentage printed for this line (a DISC / Disc % column). Null if the line has none. Do not apply it yourself.' },
          gst_percent: { type: 'number', description: 'The GST % for this line exactly as printed or derived from a printed tax summary. 0 when the document shows no tax. NEVER assume 18.' },
          material_match: { type: ['string', 'null'], description: 'For a material line: the EXACT name (character-for-character) from the known inventory item list, only if confident this is the same product under a different term. Otherwise null.' },
          material_confidence: { type: 'number', description: '0-1 confidence that material_match is the same product (0 if material_match is null).' },
          cost_head: {
            type: 'string', enum: COST_HEADS,
            description: 'The single cost head this line belongs to, judged from THIS line\'s description and type. Material lines: boards, plywood, MDF, HDHMR, BWP, MR sheets -> raw_boards; laminates, veneers, skins, sunmica -> skins; edge tape, edge banding, PVC tape -> edgeband; fevicol, adhesives, glue, gum -> adhesives; hinges, channels, handles, screws, locks, fittings and other hardware -> hardware; anything else material (consumables, packing) -> other; transport, freight, cartage, loading and unloading charges -> transport; any other charge that is not a material or labour -> miscellaneous. Labour lines: labour wages on site -> site_labour, factory helper wages -> factory_labour, salary -> employee_salary. Ignore the slip-level Cost Head boxes for this decision: they are only a hint.',
          },
        },
        required: ['description', 'item_type', 'quantity', 'rate_inclusive', 'gst_percent', 'cost_head'],
      },
    },
    payments: {
      type: 'array',
      description: 'Each non-blank row of the Payment Details table.',
      items: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['cash', 'rtgs_neft', 'credit'] },
          amount: { type: 'number' },
          utr_reference: { type: ['string', 'null'] },
          received_by: { type: ['string', 'null'], description: 'Only for the Cash Payment Received section.' },
        },
        required: ['mode', 'amount'],
      },
    },
    amount_in_words: { type: ['string', 'null'] },
    grand_total: { type: ['number', 'null'], description: 'The final amount payable, after any discount.' },
    tax_total: { type: ['number', 'null'], description: 'The total GST / IGST / CGST+SGST amount printed on the document. Null or 0 if the document shows no tax at all.' },
    discount: { type: ['number', 'null'], description: 'Total discount deducted at the bottom of the document, as a positive number. Null if none.' },
    remarks: { type: ['string', 'null'] },
  },
  required: ['document_type', 'line_items', 'payments'],
}

// Anthropic answers a transient overload with 529 (or 503); retry those with backoff.
async function callAnthropic(apiKey: string, body: unknown): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    })
    if (resp.ok) return resp.json()
    if (![503, 529].includes(resp.status) || attempt === 3) {
      throw new Error(`Anthropic API error (${resp.status}): ${await resp.text()}`)
    }
    console.log(`extract-supplier-bill-scan: Anthropic ${resp.status} (overloaded), retrying attempt ${attempt + 1}/3`)
    await new Promise((r) => setTimeout(r, attempt * 2000))
  }
}

// deno-lint-ignore no-explicit-any
async function extractBill(apiKey: string, mimeType: string, fileBase64: string, prompt: string, extra?: string): Promise<any> {
  // A PDF goes in as a 'document' block so every page of a multi-page scan is read.
  const fileBlock = mimeType === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: mimeType, data: fileBase64 } }
    : { type: 'image', source: { type: 'base64', media_type: mimeType, data: fileBase64 } }
  const result = await callAnthropic(apiKey, {
    model: MODEL,
    max_tokens: 8000,
    tools: [{
      name: 'extract_bill_slip',
      description: 'Report every field found on the photographed Bill / Payment Slip.',
      input_schema: EXTRACT_SCHEMA,
    }],
    tool_choice: { type: 'tool', name: 'extract_bill_slip' },
    messages: [{
      role: 'user',
      content: [
        // The prompt (with the known lists) is cached; it comes before the file so the cache can be reused.
        { type: 'text', text: prompt, cache_control: { type: 'ephemeral' } },
        fileBlock,
        { type: 'text', text: (extra ? extra + '\n\n' : '') + 'Call extract_bill_slip with everything found on the slip.' },
      ],
    }],
  })
  // deno-lint-ignore no-explicit-any
  const toolUse = (result.content || []).find((c: any) => c.type === 'tool_use')
  if (!toolUse) throw new Error(`Claude did not return structured extraction output. Response: ${JSON.stringify(result).slice(0, 500)}`)
  return toolUse.input || {}
}

// A vendor's own bill or invoice: any layout, not the FORMGRID slip.
function vendorBillPrompt(isPdf: boolean, suppliers: string[], projects: string[], items: string[]): string {
  const list = (xs: string[]) => xs.map((n) => `- ${n}`).join('\n') || '(none on file)'
  return `First decide what this document is and report it as document_type. This is ${isPdf ? 'a PDF (it may have more than one page -- read all of them)' : 'a photo'} of a vendor's own bill or invoice. It is a supplier's document, not a FORMGRID slip, so its layout can be anything.

Read the supplier's name, GSTIN, phone and address from the vendor's own letterhead. Never copy the FORMGRID company's details into the supplier fields.
Read the bill or invoice number and the bill date (as an ISO YYYY-MM-DD date) into bill_number and bill_date.
Read every line item: description verbatim, quantity, unit, rate, GST % and the line amount. Report rate_inclusive exactly as printed in the rate column, and do not compute anything yourself. If the table has a discount column (DISC, Disc %, Discount), report each line's percentage in discount_percent: the printed rate is the price BEFORE that discount and the amount column is after it. Set rate_includes_gst false when tax is added separately at the bottom (IGST, CGST, SGST) and true when the rate already includes it. If lines carry no GST % column, set gst_percent from the tax summary (total tax divided by the amount before tax, e.g. 9,475.44 on 52,641.32 is 18). If the document prints no tax at all, gst_percent is 0 and tax_total is null: never assume 18. Report tax_total as printed. Before answering, check that quantities x rates (less discounts, plus any separate tax) equal the printed grand total, and re-read any line that does not. Use null for anything blank or illegible.
Report grand_total as printed (after discount) and any discount as a positive number in discount. The document may be a quotation or price list with no bill number, date or vendor name: report those as null and still read every line (an MRP column is the rate). Leave payments empty unless the document shows payments already made.
Assign each line its cost_head from what the line is (a material line is raw_boards, skins, edgeband, adhesives, hardware or other; freight is transport; anything else that is not material or labour is miscellaneous; a labour line is factory_labour, site_labour or employee_salary), and item_type as material or labour.

Known suppliers (supplier_match must be an exact copy from this list, or null):
${list(suppliers)}

Known Design Build projects (project_match must be the closest name from this list even if spelled differently; null only if the document names a clearly different project or none):
${list(projects)}

Known inventory items (for each MATERIAL line, material_match must be an exact copy from this list, or null, with your genuine confidence that it is the same product):
${list(items)}`
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const url = Deno.env.get('SUPABASE_URL')!
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const apiKey = Deno.env.get('ANTHROPIC_API_KEY')
  const authHeader = req.headers.get('Authorization') ?? ''

  const asCaller = createClient(url, anonKey, { global: { headers: { Authorization: authHeader } } })
  const { data: { user: caller } } = await asCaller.auth.getUser(authHeader.replace(/^Bearer\s+/i, ""))
  if (!caller) return json({ error: 'Not signed in.' }, 401)
  const { data: active } = await asCaller.rpc('is_active_user')
  if (!active) return json({ error: 'Your account is not active.' }, 403)

  if (!apiKey) {
    return json({ error: 'ANTHROPIC_API_KEY is not set on this project. Add it under Supabase dashboard -> Edge Functions -> Secrets.' }, 500)
  }

  let body: { bill_id?: string; kind?: string; rescan?: boolean }
  try { body = await req.json() } catch { return json({ error: 'Invalid JSON body.' }, 400) }
  const billId = String(body.bill_id ?? '')
  const vendorMode = body.kind === 'vendor'
  const rescan = body.rescan === true
  if (!billId) return json({ error: 'bill_id is required.' }, 400)

  const admin = createClient(url, serviceKey)

  const { data: bill, error: billErr } = await admin.from('supplier_bills').select('*').eq('id', billId).single()
  if (billErr || !bill) return json({ error: 'Bill not found.' }, 404)
  if (!rescan && bill.created_by !== caller.id) return json({ error: 'You can only extract a bill you uploaded.' }, 403)
  if (!bill.scan_image_path) return json({ error: 'This bill has no scanned image.' }, 400)
  if (rescan && bill.status !== 'pending_review') return json({ error: 'Only a bill still in review can be rescanned.' }, 400)

  try {
    const { data: fileBlob, error: dlErr } = await admin.storage.from('scan-uploads').download(bill.scan_image_path)
    if (dlErr || !fileBlob) throw new Error('Could not read the uploaded image.')
    const bytes = new Uint8Array(await fileBlob.arrayBuffer())
    const fileBase64 = encodeBase64(bytes)
    const isPdf = /\.pdf$/i.test(bill.scan_image_path)
    const mimeType = isPdf ? 'application/pdf'
      : /\.png$/i.test(bill.scan_image_path) ? 'image/png'
      : /\.webp$/i.test(bill.scan_image_path) ? 'image/webp'
      : 'image/jpeg'

    const [{ data: suppliers }, { data: projects }, { data: items }] = await Promise.all([
      admin.from('suppliers').select('id, name').eq('active', true),
      admin.rpc('design_projects_with_expenses').then(async ({ data: ids }) => await admin.from('design_projects').select('id, name').in('id', (ids as string[] | null)?.length ? (ids as string[]) : ['00000000-0000-0000-0000-000000000000'])),
      admin.from('inventory_items').select('id, name').eq('active', true),
    ])
    const supplierIdMap = new Map((suppliers || []).map((s: { id: string; name: string }) => [s.name, s.id]))
    const projectIdMap = new Map((projects || []).map((p: { id: string; name: string }) => [p.name, p.id]))
    const itemIdMap = new Map((items || []).map((i: { id: string; name: string }) => [i.name, i.id]))

    const slipPrompt = `First decide what this document is and report it as document_type. This is ${isPdf ? 'a scanned PDF (it may have more than one page -- read all of them; a front+back slip or a multi-page scan is still one bill)' : 'a photo'} of a FORMGRID "Bill / Payment Slip" -- an internal record of a supplier purchase. It has:
Header: Bill No., Date, Supplier Name, Project Name, Project Code, Type of Expense (checkboxes), Cost Head (checkboxes: Factory Labour, Site Labour, Laminate and Veneer, Employee Salary, Factory Consumables, Raw Boards, Fevicol/Adhesives, Other; on a line, a board is raw_boards, a laminate or veneer is skins, edge tape is edgeband, hardware is hardware, anything else material is other).
A line-item table: S.No, Description of Goods/Services, Type, Unit, Quantity, Rate (inclusive of GST), Total Amount (inclusive of GST), GST %.
Payment Details: a table of Payment Mode (Cash Paid / Account Transfer RTGS-NEFT / Added to Credit Account), Amount, Remarks -- and a separate Cash Payment Received section (amount, received by name) when a cash seal/stamp is present.
Amount in Words, Grand Total, Remarks, Prepared By.

Extract every field. The Type of Expense and Cost Head boxes in the header are INDICATIVE only: report them as written, but do not let them decide the line items. Assign each line item its own cost_head from what that line is. Rates and totals are GST-inclusive as printed -- report rate_inclusive exactly as written, do not compute anything yourself. Use null for any field that is blank or illegible.

If the supplier is not on the known list, still read supplier_text exactly as written, and read any GSTIN, phone and address printed for the supplier into supplier_gstin, supplier_phone and supplier_address. Never copy the FORMGRID company's own details into those fields.

Known suppliers (match supplier_text against this list; supplier_match must be an exact copy from here or null):
${[...supplierIdMap.keys()].map((n) => `- ${n}`).join('\n') || '(none on file)'}

Known Design Build projects (match project_text against this list; project_match must be the CLOSEST name from here, even if spelled differently, or null only when the document clearly names a different project):
${[...projectIdMap.keys()].map((n) => `- ${n}`).join('\n') || '(none on file)'}

Known inventory items (for each MATERIAL line, match its description against this list even when the wording differs -- e.g. "18mm MR Ply" and "Century Ply 18mm Marine Grade" can be the same product. material_match must be an exact copy from this list or null, with your genuine confidence 0-1 that it's the same product, not just a similar one):
${[...itemIdMap.keys()].map((n) => `- ${n}`).join('\n') || '(none on file)'}`

    const prompt = vendorMode
      ? vendorBillPrompt(isPdf, [...supplierIdMap.keys()], [...projectIdMap.keys()], [...itemIdMap.keys()])
      : slipPrompt

    let extracted = await extractBill(apiKey, mimeType, fileBase64, prompt)
    // A rescan means the first reading had a mistake. Read it again from scratch knowing that, then check the
    // second reading against the document line by line and correct it.
    if (rescan) {
      const { data: prevLines } = await admin.from('supplier_bill_items')
        .select('description, quantity, unit_text, rate_inclusive, gst_percent').eq('bill_id', billId).order('sort_order')
      const prevSummary = JSON.stringify({
        bill_number: bill.internal_bill_number, bill_date: bill.bill_date, supplier: bill.supplier_text,
        stored_total: bill.grand_total, previous_lines: prevLines ?? [], previous_remarks: bill.remarks,
      })
      const deep = `DEEP RESCAN. The person checking this bill says the earlier scan of it contained a mistake (wrong lines, quantities, rates, GST, discount, total, bill number or date). Do not trust it: here is what it stored, only so you know what to doubt -- ${prevSummary}\nRead the document again from scratch, slowly, in this order: (1) every printed column header and what each column means; (2) every line, digit by digit, including handwriting, with its quantity, unit, rate, discount and amount column; (3) the tax summary, discount, round-off and the printed grand total. Do not skip, merge or invent lines. Check that the lines (less discounts, plus any separately printed tax) add up to the printed grand total, and if they do not, re-read the lines until they do or until you are sure which figure on the document is unreadable.`
      extracted = await extractBill(apiKey, mimeType, fileBase64, prompt, deep)
      const verify = `VERIFY. This is a first reading of the document: ${JSON.stringify(extracted)}\nCompare it to the document line by line and correct every difference (missing or extra lines, quantities, units, rates, discount %, GST, totals, bill number, date, supplier). Make sure the lines add up to the printed grand total. Report the corrected full extraction.`
      extracted = await extractBill(apiKey, mimeType, fileBase64, prompt, verify)
    }

    // A vendor bill can be a quotation, price list or estimate with no bill number or vendor name, so in
    // vendor mode whatever was read is kept and the missing details are filled in by hand in review.
    const expected = vendorMode ? 'vendor_bill' : 'formgrid_slip'
    if (!vendorMode && extracted.document_type !== expected) {
      if (rescan) return json({ error: 'This does not read as a FORMGRID Bill / Payment Slip, so the bill was left as it was.' }, 422)
      await admin.from('supplier_bills').delete().eq('id', billId)
      return json({
        error: vendorMode
          ? 'This is a FORMGRID Bill / Payment Slip. Use Scan FORMGRID bill for it.'
          : 'This is a vendor\'s own bill, not a FORMGRID slip. Use Scan vendor bill for it.',
      })
    }

    // The rescan succeeded, so the old reading's lines and payments are replaced by the new one.
    if (rescan) {
      const { error: delItemsErr } = await admin.from('supplier_bill_items').delete().eq('bill_id', billId)
      if (delItemsErr) throw new Error(`Could not clear the old lines: ${delItemsErr.message}`)
      const { error: delPayErr } = await admin.from('supplier_bill_payments').delete().eq('bill_id', billId)
      if (delPayErr) throw new Error(`Could not clear the old payments: ${delPayErr.message}`)
      await admin.from('supplier_bills').update({ remarks: null }).eq('id', billId)
    }

    const supplierId = extracted.supplier_match ? supplierIdMap.get(extracted.supplier_match) ?? null : null
    // The project is matched only against projects that already have expenses, closest name first. A name that
    // matches none is NOT turned into a new project: it is kept as project_text for the auditor to decide
    // whether it is an existing project or a new one.
    const projectName = String(extracted.project_text ?? '').trim()
    const isPlaceholder = projectName.length < 2 || /^(na|n\/a|none|nil|-+)$/i.test(projectName)
    const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '')
    let designProjectId: string | null = extracted.project_match ? projectIdMap.get(extracted.project_match) ?? null : null
    if (!designProjectId && !isPlaceholder) {
      const want = norm(projectName)
      const hit = [...projectIdMap.entries()].find(([n]) => { const k = norm(n); return k && (k === want || (want.length >= 4 && (k.includes(want) || want.includes(k)))) })
      if (hit) designProjectId = hit[1]
    }
    const unmatchedProjectText = !designProjectId && !isPlaceholder ? projectName : null

    const fieldConfidence = {
      bill_number: extracted.bill_number_confidence ?? null,
      bill_date: extracted.bill_date_confidence ?? null,
      supplier_name: extracted.supplier_confidence ?? null,
      project: extracted.project_confidence ?? null,
    }

    await admin.from('supplier_bills').update({
      internal_bill_number: extracted.bill_number || bill.internal_bill_number,
      bill_date: extracted.bill_date || bill.bill_date,
      supplier_id: supplierId,
      supplier_text: extracted.supplier_text ?? null,
      supplier_details: {
        name: extracted.supplier_text ?? null,
        gstin: extracted.supplier_gstin ?? null,
        phone: extracted.supplier_phone ?? null,
        address: extracted.supplier_address ?? null,
      },
      design_project_id: designProjectId,
      // Indicative only: replaced below by what the line items show, once they are read.
      expense_nature: extracted.expense_nature || 'material',
      cost_heads: (extracted.cost_heads || []).filter((h: string) => COST_HEADS.includes(h)),
      amount_in_words: extracted.amount_in_words ?? null,
      remarks: extracted.remarks ?? null,
      field_confidence: fieldConfidence,
      prepared_by: caller.id,
    }).eq('id', billId)

    // The model can return the lines as a JSON string or a single object; normalise to a clean array and
    // drop anything the table would reject (quantity must be > 0, rate and GST >= 0).
    let rawLines: unknown = extracted.line_items
    if (typeof rawLines === 'string') { try { rawLines = JSON.parse(rawLines) } catch { rawLines = [] } }
    if (rawLines && !Array.isArray(rawLines)) rawLines = [rawLines]
    const num = (v: unknown) => { const n = Number(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0 }
    let lineItems = ((rawLines || []) as Array<Record<string, unknown>>)
      .filter((l) => l && typeof l === 'object' && String(l.description ?? '').trim())
      .map((l) => ({
        ...l,
        description: String(l.description).trim(),
        item_type: l.item_type === 'labour' ? 'labour' : 'material',
        quantity: num(l.quantity) > 0 ? num(l.quantity) : 1,
        rate_inclusive: Math.max(0, num(l.rate_inclusive)),
        gst_percent: Math.max(0, num(l.gst_percent)),
      })) as unknown as Array<{
      description: string; item_type: 'material' | 'labour'; unit_text?: string | null
      quantity: number; rate_inclusive: number; gst_percent: number
      material_match?: string | null; material_confidence?: number; cost_head?: string | null
    }>

    // The printed rate is before the line discount and, on many quotations, before tax. Rather than trust
    // one reading (and never assume GST), try each plausible reading of the tax and keep the first whose
    // lines add up to the bill's printed total: as read, then the rate is already the final price (with
    // or without the GST split), then one flat GST rate added on top. Nothing matching = keep as read and warn.
    const discount = num(extracted.discount)
    const printedTotal = num(extracted.grand_total)
    const taxPrinted = num((extracted as { tax_total?: unknown }).tax_total) > 0
    const R4 = (n: number) => Math.round(n * 10000) / 10000
    type L = (typeof lineItems)[number]
    const netOf = (l: L) => {
      const d = Math.min(100, Math.max(0, num((l as unknown as { discount_percent?: unknown }).discount_percent)))
      return l.rate_inclusive * (1 - d / 100)
    }
    const incl = (l: L) => (l as unknown as { rate_includes_gst?: unknown }).rate_includes_gst !== false
    type Variant = { name: string; rate: (l: L) => number; gst: (l: L) => number }
    const variants: Variant[] = [
      { name: 'as read', rate: (l) => netOf(l) * (incl(l) ? 1 : 1 + l.gst_percent / 100), gst: (l) => l.gst_percent },
    ]
    const noTax: Variant = { name: 'rate is final, no GST on the bill', rate: (l) => netOf(l), gst: () => 0 }
    const finalIncl: Variant = { name: 'rate already includes the printed GST', rate: (l) => netOf(l), gst: (l) => l.gst_percent }
    variants.push(...(taxPrinted ? [finalIncl, noTax] : [noTax, finalIncl]))
    for (const rate of [5, 12, 18, 28]) variants.push({ name: `GST ${rate}% added on top`, rate: (l) => netOf(l) * (1 + rate / 100), gst: () => rate })
    const totalOf = (v: Variant) => lineItems.reduce((t, l) => t + l.quantity * R4(v.rate(l)), 0)
    const tol = Math.max(1, printedTotal * 0.002)
    let chosen = variants[0]
    let applyDiscount = false
    let warning: string | null = null
    if (printedTotal > 0 && lineItems.length) {
      let found = false
      for (const v of variants) {
        const t = totalOf(v)
        if (Math.abs(t - printedTotal) <= tol) { chosen = v; found = true; break }
        if (discount > 0 && Math.abs(t - discount - printedTotal) <= tol) { chosen = v; applyDiscount = true; found = true; break }
      }
      if (!found) {
        const t = totalOf(variants[0])
        applyDiscount = discount > 0
        warning = `Total does not match: the lines add up to ${(t - (applyDiscount ? discount : 0)).toFixed(2)} but the bill's printed total is ${printedTotal.toFixed(2)} (difference ${(t - (applyDiscount ? discount : 0) - printedTotal).toFixed(2)}). Check quantities, rates, discount and GST against the bill.`
      } else if (chosen !== variants[0]) {
        warning = `GST adjusted so the lines match the printed total: ${chosen.name}. Check it is right.`
      }
    } else if (printedTotal <= 0 && discount > 0) applyDiscount = true
    lineItems = lineItems.map((l) => ({ ...l, rate_inclusive: R4(chosen.rate(l)), gst_percent: chosen.gst(l) }))
    // A bill-level discount is spread across the lines in proportion, so the stored total is the net amount payable.
    const gross = lineItems.reduce((t, l) => t + l.quantity * l.rate_inclusive, 0)
    if (applyDiscount && discount > 0 && gross > discount) {
      const f = (gross - discount) / gross
      lineItems = lineItems.map((l) => ({ ...l, rate_inclusive: R4(l.rate_inclusive * f) }))
    }
    if (warning) await admin.from('supplier_bills').update({ remarks: [extracted.remarks, `[Scan check] ${warning}`].filter(Boolean).join('\n') }).eq('id', billId)

    const prepared = lineItems.map((li, i) => {
      const matchedItemId = li.material_match ? itemIdMap.get(li.material_match) ?? null : null
      const confidence = li.material_confidence ?? 0
      const autoApply = !!matchedItemId && confidence >= 0.95
      return {
        li, matchedItemId, confidence, autoApply,
        row: {
          bill_id: billId,
          description: li.description,
          description_text: li.description,
          item_type: li.item_type,
          inventory_item_id: autoApply ? matchedItemId : null,
          unit_text: li.unit_text ?? null,
          quantity: li.quantity,
          rate_inclusive: li.rate_inclusive,
          gst_percent: li.gst_percent,
          field_confidence: { material_match: confidence },
          cost_head: li.cost_head && COST_HEADS.includes(li.cost_head) ? li.cost_head : null,
          sort_order: i,
        },
      }
    })
    if (prepared.length) {
      const { data: insertedItems, error: itemErr } = await admin.from('supplier_bill_items')
        .insert(prepared.map((p) => p.row)).select('id, sort_order')
      if (itemErr) throw new Error(`Could not save the line items: ${itemErr.message}`)
      const idBySort = new Map((insertedItems || []).map((r: { id: string; sort_order: number }) => [r.sort_order, r.id]))
      const suggestions = prepared
        .filter((p) => p.matchedItemId && p.li.item_type === 'material')
        .map((p) => ({
          supplier_bill_item_id: idBySort.get(p.row.sort_order),
          suggested_inventory_item_id: p.matchedItemId,
          confidence: p.confidence,
          status: p.autoApply ? 'confirmed' : 'pending',
          reasoning: `Matched "${p.li.description}" to "${p.li.material_match}".`,
          decided_by: null,
          decided_at: p.autoApply ? new Date().toISOString() : null,
        }))
      if (suggestions.length) await admin.from('material_match_suggestions').insert(suggestions)
    }

    // The bill's cost heads and expense nature now come from the line items, which were analysed one by
    // one. The slip's own boxes stay as a hint only, used when there are no lines to read.
    if (lineItems.length) {
      const heads = [...new Set(lineItems.map((li) => li.cost_head).filter((h): h is string => !!h && COST_HEADS.includes(h)))]
      const types = new Set(lineItems.map((li) => li.item_type))
      const nature = types.has('material') && types.has('labour') ? 'both' : types.has('labour') ? 'labour' : 'material'
      await admin.from('supplier_bills').update({ cost_heads: heads, expense_nature: nature }).eq('id', billId)
    }

    const payments = (extracted.payments || []) as Array<{
      mode: 'cash' | 'rtgs_neft' | 'credit'; amount: number; utr_reference?: string | null; received_by?: string | null
    }>
    if (payments.length) {
      await admin.from('supplier_bill_payments').insert(payments.map((p) => ({
        bill_id: billId, mode: p.mode, allocated_amount: p.amount,
        utr_reference: p.utr_reference ?? null, received_by: p.received_by ?? null, created_by: caller.id,
      })))
    }

    return json({ ok: true, warning, line_items: lineItems.length, payments: payments.length, grand_total: extracted.grand_total ?? null })
  } catch (e) {
    const message = e instanceof Error ? e.message : (e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : JSON.stringify(e))
    console.error('extract-supplier-bill-scan failed for bill', billId, ':', message)
    return json({ error: message }, 500)
  }
})
