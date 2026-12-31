// Read-only view of one ESI record, in the sections of the form. Used for
// the supervisor's review step, their submitted copy, and the report detail.
import { DOCUMENTS, GENDERS, MARITAL_STATUSES, RELATIONSHIPS, TEXT, bi, formatDate, type Bi, type DocType, type EsiFormData } from '../../lib/esiForm'
import type { EsiRecord } from '../../lib/esi'

type Values = EsiFormData | EsiRecord

const label = (map: Record<string, Bi>, key: string) => (map[key] ? bi(map[key]) : key)

function Item({ name, value, wide }: { name: Bi; value: string | null | undefined; wide?: boolean }) {
  return (
    <div className={wide ? 'sm:col-span-2' : ''}>
      <dt className="text-xs text-stone-500">{bi(name)}</dt>
      <dd className="text-sm text-stone-800 whitespace-pre-wrap break-words">
        {value || <span className="text-stone-400">—</span>}
      </dd>
    </div>
  )
}

function Section({ title, children }: { title: Bi; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-amber-100 bg-white p-4">
      <h2 className="mb-3 text-sm font-semibold text-amber-900">{bi(title)}</h2>
      {children}
    </section>
  )
}

export function EsiDetails({ data, renderDocument }: {
  data: Values
  /** Draws the photo shown beside the details it supports. */
  renderDocument?: (type: DocType) => React.ReactNode
}) {
  const photos = (...types: DocType[]) => renderDocument && (
    <div className="flex flex-wrap gap-4 sm:col-span-2">
      {types.map((t) => (
        <div key={t} data-testid={`esi-view-${t}`}>
          <p className="mb-1 text-xs text-stone-500">{bi(DOCUMENTS[t].name)}</p>
          {renderDocument(t)}
        </div>
      ))}
    </div>
  )
  return (
    <div className="space-y-3">
      <Section title={TEXT.personal}>
        <dl className="grid gap-3 sm:grid-cols-2">
          <Item name={TEXT.first_name} value={data.first_name} />
          <Item name={TEXT.middle_name} value={data.middle_name} />
          <Item name={TEXT.last_name} value={data.no_surname ? bi(TEXT.no_surname) : data.last_name} />
          <Item name={TEXT.date_of_joining} value={formatDate(data.date_of_joining)} />
          <Item name={TEXT.date_of_birth} value={formatDate(data.date_of_birth)} />
          <Item name={TEXT.mobile} value={data.mobile} />
          <Item name={TEXT.gender} value={label(GENDERS, data.gender)} />
          <Item name={TEXT.marital_status} value={label(MARITAL_STATUSES, data.marital_status)} />
          <Item name={TEXT.aadhaar} value={data.aadhaar} wide />
          {photos('aadhaar_front', 'aadhaar_back')}
          <Item name={TEXT.pan} value={data.pan} wide />
          {photos('pan_front')}
          <Item name={TEXT.permanent_address} value={data.permanent_address} wide />
          <Item name={TEXT.current_address} value={data.current_address} wide />
        </dl>
      </Section>
      <Section title={TEXT.uan_section}>
        <dl className="grid gap-3 sm:grid-cols-2">
          <Item name={TEXT.uan} value={data.uan} wide />
          {photos('uan_screenshot')}
        </dl>
      </Section>
      <Section title={TEXT.bank}>
        <dl className="grid gap-3 sm:grid-cols-2">
          <Item name={TEXT.bank_account} value={data.bank_account} />
          <Item name={TEXT.ifsc} value={data.ifsc} />
          {photos('bank_passbook')}
        </dl>
      </Section>
      <Section title={TEXT.family}>
        {data.family.length === 0 && <p className="text-sm text-stone-400">{bi(TEXT.no_members)}</p>}
        <div className="space-y-3">
          {data.family.map((m, i) => (
            <div key={i} data-testid="esi-member-view" className="border-t border-gray-100 pt-3 first:border-0 first:pt-0">
              <h3 className="mb-2 text-xs font-semibold text-stone-600">{bi(TEXT.member)} {i + 1}</h3>
              <dl className="grid gap-3 sm:grid-cols-2">
                <Item name={TEXT.first_name} value={m.first_name} />
                <Item name={TEXT.member_middle_name} value={m.middle_name} />
                <Item name={TEXT.last_name} value={m.last_name} />
                <Item name={TEXT.date_of_birth} value={formatDate(m.date_of_birth)} />
                <Item name={TEXT.relationship} value={label(RELATIONSHIPS, m.relationship)} />
              </dl>
            </div>
          ))}
        </div>
      </Section>
    </div>
  )
}
