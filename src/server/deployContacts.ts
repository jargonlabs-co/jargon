import { uid } from './crypto'
import type { Contact } from './types'
import { extraAttrs } from '../shared/fieldCatalog'
import { normalizeLinkedInUrl } from '../shared/linkedinUrl'

export type DeployContactInput = {
  name: string
  company?: string
  title?: string
  email?: string
  phone?: string
  city?: string
  linkedinUrl?: string
  accountName?: string
  notes?: string
  context?: string[]
  companyDomain?: string
  companyIndustry?: string
  companySize?: string
  companyRevenue?: string
  attrs?: Record<string, unknown>
}

export const MAX_CONTACTS = 100

function asTrimmed(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function foldKey(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
}

function folded(record: Record<string, unknown>): Map<string, unknown> {
  const map = new Map<string, unknown>()
  for (const [key, value] of Object.entries(record)) {
    const foldedKey = foldKey(key)
    if (!foldedKey || map.has(foldedKey)) continue
    map.set(foldedKey, value)
  }
  return map
}

function asStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 8)
  return items.length ? items : undefined
}

function pick(fields: Map<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = asTrimmed(fields.get(foldKey(key)))
    if (value) return value
  }
  return undefined
}

function personName(fields: Map<string, unknown>): string | undefined {
  const direct = pick(fields, ['name', 'full_name', 'contact_name'])
  if (direct) return direct
  const first = pick(fields, ['first_name', 'given_name'])
  const last = pick(fields, ['last_name', 'surname', 'family_name'])
  const joined = [first, last].filter(Boolean).join(' ')
  return joined || undefined
}

function normalizeContactRow(
  record: Record<string, unknown>
): DeployContactInput | { error: string } {
  const fields = folded(record)
  const name = personName(fields)
  if (!name) return { error: 'name is required' }
  return {
    name,
    company: pick(fields, ['company', 'account', 'account_name', 'organization', 'company_name', 'employer']),
    title: pick(fields, ['title', 'job_title', 'role', 'current_title']),
    email: pick(fields, ['email', 'email_address', 'work_email', 'primary_email', 'business_email']),
    phone: pick(fields, ['phone', 'phone_number', 'mobile', 'mobile_phone', 'direct_dial', 'direct_phone']),
    city: pick(fields, ['city', 'location']),
    linkedinUrl: normalizeLinkedInUrl(
      pick(fields, ['linkedin_url', 'linkedin', 'profile_url', 'linkedin_profile_url'])
    ),
    accountName: pick(fields, ['account_name', 'company']),
    notes: pick(fields, ['notes', 'note', 'reason', 'signal']),
    context: asStringList(fields.get('context')),
    companyDomain: pick(fields, ['company_domain', 'domain', 'website']),
    companyIndustry: pick(fields, ['company_industry', 'industry']),
    companySize: pick(fields, ['company_size', 'employees', 'employee_count', 'headcount', 'number_of_employees']),
    companyRevenue: pick(fields, ['company_revenue', 'revenue', 'annual_revenue', 'arr']),
    attrs: extraAttrs(record, [], { keepIdentity: true })
  }
}

export function parseDeployContacts(
  raw: unknown
): { ok: true; contacts?: DeployContactInput[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true }
  if (!Array.isArray(raw)) return { ok: false, error: 'contacts must be an array' }
  if (raw.length === 0) {
    return { ok: false, error: 'contacts must include at least one person' }
  }
  if (raw.length > MAX_CONTACTS) {
    return { ok: false, error: `contacts is limited to ${MAX_CONTACTS} people` }
  }

  const contacts: DeployContactInput[] = []
  for (let i = 0; i < raw.length; i++) {
    const row = raw[i]
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      return { ok: false, error: `contacts[${i}] must be an object` }
    }
    const parsed = normalizeContactRow(row as Record<string, unknown>)
    if ('error' in parsed) return { ok: false, error: `contacts[${i}].${parsed.error}` }
    contacts.push(parsed)
  }
  return { ok: true, contacts }
}

export function parseRequiredContacts(
  raw: unknown
): { ok: true; contacts: DeployContactInput[] } | { ok: false; error: string } {
  const parsed = parseDeployContacts(raw)
  if (!parsed.ok) return parsed
  if (!parsed.contacts?.length) {
    return { ok: false, error: 'contacts is required — pass the people to put in the queue' }
  }
  return { ok: true, contacts: parsed.contacts }
}

/** Prompt describes a researched/named list; do not silently hydrate CRM. */
export function promptNeedsExplicitContacts(prompt: string): boolean {
  return /crustdata|these \d+|this list|the following|ranked (companies|list)|linkedin\.com\/in|@[\w.-]+\.[a-z]{2,}/i.test(
    prompt
  )
}

function parseJsonValue(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function jsonArraysIn(text: string): unknown[] {
  const found: unknown[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '[') continue
    let depth = 0
    for (let j = i; j < text.length; j++) {
      const ch = text[j]
      if (ch === '[') depth++
      else if (ch === ']') {
        depth--
        if (depth === 0) {
          const value = parseJsonValue(text.slice(i, j + 1))
          if (Array.isArray(value)) found.push(value)
          i = j
          break
        }
      }
    }
  }
  return found
}

function splitTableRow(line: string): string[] {
  return line
    .replace(/^\s*\|/, '')
    .replace(/\|\s*$/, '')
    .split('|')
    .map((cell) => cell.trim())
}

function isTableDivider(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}/.test(line)
}

const EMAIL_HEADERS = new Set(['email', 'email_address', 'work_email', 'primary_email', 'business_email'])
const LINKEDIN_HEADERS = new Set([
  'linkedin',
  'linkedin_url',
  'profile_url',
  'linkedin_profile_url',
  'linkedinurl'
])

function headerField(cell: string): string | null {
  const t = cell.toLowerCase().replace(/\s+/g, ' ').trim()
  if (!t) return null
  if (t === 'contact' || t === 'person') return 'name'
  return t.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
}

function cellForField(field: string, raw: string): string | undefined {
  if (EMAIL_HEADERS.has(field)) return cellEmail(raw) ?? asTrimmed(raw)
  if (LINKEDIN_HEADERS.has(field)) return cellUrl(raw) ?? asTrimmed(raw)
  return asTrimmed(raw)
}

function cellUrl(cell: string): string | undefined {
  const md = cell.match(/\]\((https?:\/\/[^)\s]+|(?:www\.)?linkedin\.com\/[^)\s]+)\)/i)
  if (md?.[1]) return md[1]
  const raw = cell.match(/https?:\/\/[^\s)|]+|(?:www\.)?linkedin\.com\/[^\s)|]+/i)
  return raw?.[0]
}

function cellEmail(cell: string): string | undefined {
  return cell.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]
}

function namedRows(records: Record<string, unknown>[] | undefined): DeployContactInput[] | undefined {
  if (!records) return undefined
  const rows: DeployContactInput[] = []
  for (const record of records) {
    const parsed = normalizeContactRow(record)
    if (!('error' in parsed)) rows.push(parsed)
  }
  return rows.length ? rows : undefined
}

function capList<T>(rows: T[]): { rows: T[]; omitted: number } {
  if (rows.length <= MAX_CONTACTS) return { rows, omitted: 0 }
  return { rows: rows.slice(0, MAX_CONTACTS), omitted: rows.length - MAX_CONTACTS }
}

function isKeyHeader(headers: Array<string | null>, requireName: boolean): boolean {
  const hasName = headers.includes('name') || headers.includes('first_name') || headers.includes('last_name')
  if (requireName) return hasName
  return (
    hasName ||
    headers.some(
      (h) =>
        h != null &&
        (EMAIL_HEADERS.has(h) ||
          LINKEDIN_HEADERS.has(h) ||
          h === 'contact_id' ||
          h === 'crm_id' ||
          h === 'hubspot_id' ||
          h === 'id')
    )
  )
}

function extractMarkdownTableRecords(prompt: string, requireName = true): Record<string, unknown>[] | undefined {
  const lines = prompt.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('|')) continue
    const headers = splitTableRow(lines[i]).map(headerField)
    if (!isKeyHeader(headers, requireName)) continue
    let rowIndex = i + 1
    if (rowIndex < lines.length && isTableDivider(lines[rowIndex])) rowIndex++
    const rows: Record<string, unknown>[] = []
    for (; rowIndex < lines.length; rowIndex++) {
      const line = lines[rowIndex]
      if (!line.includes('|') || isTableDivider(line)) break
      const cells = splitTableRow(line)
      const record: Record<string, unknown> = {}
      headers.forEach((field, idx) => {
        if (!field) return
        record[field] = cellForField(field, cells[idx] ?? '')
      })
      rows.push(record)
    }
    if (rows.length) return rows
  }
  return undefined
}

function splitCsvRow(line: string, delim: string): string[] {
  const cells: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"'
        i += 1
      } else {
        quoted = !quoted
      }
      continue
    }
    if (ch === delim && !quoted) {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function extractCsvRecords(prompt: string, requireName = true): Record<string, unknown>[] | undefined {
  const lines = prompt.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || line.includes('|')) continue
    const delim = line.includes('\t') ? '\t' : line.includes(',') ? ',' : ''
    if (!delim) continue
    const headers = splitCsvRow(line, delim).map(headerField)
    if (!isKeyHeader(headers, requireName)) continue
    const rows: Record<string, unknown>[] = []
    for (let rowIndex = i + 1; rowIndex < lines.length; rowIndex++) {
      const rawLine = lines[rowIndex].trim()
      if (!rawLine) break
      if (rawLine.includes('|') || !rawLine.includes(delim)) break
      const cells = splitCsvRow(rawLine, delim)
      const record: Record<string, unknown> = {}
      headers.forEach((field, idx) => {
        if (!field) return
        record[field] = cellForField(field, cells[idx] ?? '')
      })
      rows.push(record)
    }
    if (rows.length) return rows
  }
  return undefined
}

export type ContactExtract = { contacts: DeployContactInput[]; omitted: number }
export type RecordExtract = { rows: Record<string, unknown>[]; omitted: number }

/** Claude connectors often cache tool schemas — only `prompt` is sendable. Pull people out of that text. */
export function extractContactsReport(prompt: string): ContactExtract | undefined {
  for (const value of jsonArraysIn(prompt)) {
    if (!Array.isArray(value)) continue
    const records = value.filter(
      (row): row is Record<string, unknown> => !!row && typeof row === 'object' && !Array.isArray(row)
    )
    const named = namedRows(records)
    if (named?.length) {
      const capped = capList(named)
      return { contacts: capped.rows, omitted: capped.omitted }
    }
  }
  const named = namedRows(extractMarkdownTableRecords(prompt)) ?? namedRows(extractCsvRecords(prompt))
  if (!named?.length) return undefined
  const capped = capList(named)
  return { contacts: capped.rows, omitted: capped.omitted }
}

export function extractContactsFromPrompt(prompt: string): DeployContactInput[] | undefined {
  return extractContactsReport(prompt)?.contacts
}

/** Rows keyed by email, LinkedIn URL, CRM id, or name (no single column required), from JSON, a markdown table, or CSV. */
export function extractRecordsReport(text: string): RecordExtract | undefined {
  for (const value of jsonArraysIn(text)) {
    if (!Array.isArray(value)) continue
    const rows = value.filter(
      (row): row is Record<string, unknown> => !!row && typeof row === 'object' && !Array.isArray(row)
    )
    if (rows.length) {
      const capped = capList(rows)
      return { rows: capped.rows, omitted: capped.omitted }
    }
  }
  const rows = extractMarkdownTableRecords(text, false) ?? extractCsvRecords(text, false)
  if (!rows?.length) return undefined
  const capped = capList(rows)
  return { rows: capped.rows, omitted: capped.omitted }
}

export function extractRecordsFromText(text: string): Record<string, unknown>[] | undefined {
  return extractRecordsReport(text)?.rows
}

export const PROMPT_CONTACTS_HINT =
  'Include the people in prompt as JSON or a table. A name, or a first and last name, is enough, and every other column is kept. Any column can be used in a sequence as {{column_name}}. Example: [{"first_name":"Ada","last_name":"Lopez","company":"Acme","email":"ada@acme.com"}].'

export function toManualContacts(
  orgId: string,
  projectId: string,
  inputs: DeployContactInput[]
): Contact[] {
  const now = Date.now()
  return inputs.map((p, i) => {
    const company = p.company ?? ''
    return {
      id: uid('ct'),
      orgId,
      projectId,
      name: p.name,
      company,
      title: p.title ?? '',
      email: p.email ?? '',
      phone: p.phone ?? '',
      city: p.city ?? '',
      status: i === 0 ? ('active' as const) : ('queued' as const),
      stepIndex: 0,
      notes: p.notes ?? '',
      source: 'manual' as const,
      accountName: p.accountName ?? company,
      linkedinUrl: normalizeLinkedInUrl(p.linkedinUrl),
      companyDomain: p.companyDomain,
      companyIndustry: p.companyIndustry,
      companySize: p.companySize,
      companyRevenue: p.companyRevenue,
      context: p.context,
      attrs: p.attrs && Object.keys(p.attrs).length ? p.attrs : {},
      channelsDone: [],
      createdAt: now,
      updatedAt: now
    }
  })
}
