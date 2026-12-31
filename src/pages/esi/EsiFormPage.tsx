import { useEffect, useRef, useState } from 'react'
import { Navigate, useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Loader2, Plus, Trash2 } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { EsiDetails } from '../../components/esi/EsiDetails'
import { EsiDocumentUpload } from '../../components/esi/EsiDocumentUpload'
import { EsiDocumentView } from '../../components/esi/EsiDocumentView'
import { fetchMyEsiDocuments, type MyDocuments } from '../../lib/esiDocuments'
import { useAuth } from '../../hooks/useAuth'
import { ESI_PRIVATE_QUERY, EsiError, fetchMyEsiForm, istDay, submitEsiForm, type EsiRecord } from '../../lib/esi'
import {
  DOCUMENTS, DOC_TYPES, GENDERS, MARITAL_STATUSES, RELATIONSHIPS, TEXT, bi, emptyForm, emptyMember, formatDate,
  missingDocuments, normaliseForm, toStandardDigits, todayIst, validateForm,
  type Bi, type DocIds, type DocType, type EsiErrors, type EsiFormData, type FamilyMember,
} from '../../lib/esiForm'

const toForm = (r: EsiRecord): EsiFormData => ({
  first_name: r.first_name, middle_name: r.middle_name ?? '', last_name: r.last_name ?? '',
  no_surname: r.no_surname, date_of_joining: r.date_of_joining, date_of_birth: r.date_of_birth, mobile: r.mobile,
  permanent_address: r.permanent_address, current_address: r.current_address, same_address: r.same_address,
  gender: r.gender, marital_status: r.marital_status, aadhaar: r.aadhaar, pan: r.pan ?? '', uan: r.uan ?? '',
  bank_account: r.bank_account ?? '', ifsc: r.ifsc ?? '',
  family: r.family.map((m) => ({ ...m, middle_name: m.middle_name ?? '', last_name: m.last_name ?? '' })),
})

const newRequestId = () => crypto.randomUUID()

function Field({ id, name, error, hint, optional, children }: {
  id: string; name: Bi; error?: Bi; hint?: Bi; optional?: boolean; children: React.ReactNode
}) {
  return (
    <div data-field={id}>
      <label htmlFor={id} className="block text-sm font-medium text-stone-700">
        {bi(name)}
        {optional && <span className="ml-1 text-xs font-normal text-stone-400">({bi(TEXT.optional)})</span>}
      </label>
      <div className="mt-1">{children}</div>
      {hint && <p className="mt-1 text-xs text-stone-500">{bi(hint)}</p>}
      {error && <p id={`${id}-error`} role="alert" className="mt-1 text-xs text-red-600">{bi(error)}</p>}
    </div>
  )
}

const control = 'h-11 w-full rounded-md border border-input bg-white px-3 text-base focus:outline-none focus:ring-2 focus:ring-amber-600'

function Choice({ id, value, options, onChange, invalid }: {
  id: string; value: string; options: Record<string, Bi>; onChange: (v: string) => void; invalid: boolean
}) {
  // A native select: on a phone it opens the familiar full-screen picker.
  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={control} aria-invalid={invalid}>
      <option value="">{bi(TEXT.select)}</option>
      {Object.entries(options).map(([k, v]) => <option key={k} value={k}>{bi(v)}</option>)}
    </select>
  )
}

/** One labourer's form. A new one gets its id on the labour page, before anything is sent. */
export function EsiFormPage() {
  const { formId = '' } = useParams()
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(formId)) return <Navigate to="/esi" replace />
  // The key gives every form a page of its own: nothing typed for one labourer can reach the next.
  return <LabourForm key={formId} formId={formId} />
}

function LabourForm({ formId }: { formId: string }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { employee } = useAuth()
  const mine = useQuery({
    queryKey: ['esi-my-form', employee?.id, formId],
    queryFn: () => fetchMyEsiForm(formId),
    ...ESI_PRIVATE_QUERY,
    // A background re-read must never overwrite what is being typed.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  const [form, setForm] = useState<EsiFormData | null>(null)
  const [errors, setErrors] = useState<EsiErrors>({})
  const [step, setStep] = useState<'edit' | 'review'>('edit')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [needsCheck, setNeedsCheck] = useState(false)
  const sending = useRef(false)
  const requestId = useRef(newRequestId())

  const submission = mine.data?.submission ?? null
  const locked = submission?.status === 'submitted'
  const editing = !!mine.data && !locked

  // The photos the server holds for this form. Uploads are saved as they happen,
  // so a reload or a lost connection does not lose them.
  const docs = useQuery({
    queryKey: ['esi-my-documents', employee?.id, formId],
    queryFn: () => fetchMyEsiDocuments(formId),
    enabled: editing,
    ...ESI_PRIVATE_QUERY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  // The optional screenshot of a reopened form, taken off in this visit. The server
  // is told on submit; a new one uploaded since counts as usual.
  const [uanRemoved, setUanRemoved] = useState(false)
  const held = (all: MyDocuments | undefined, t: DocType) =>
    (t === 'uan_screenshot' && uanRemoved && !all?.[t]?.staged ? undefined : all?.[t])
  const docIds: DocIds = Object.fromEntries(DOC_TYPES.map((t) => [t, held(docs.data, t)?.id]))
  const [uploading, setUploading] = useState<Partial<Record<DocType, boolean>>>({})
  const docsBusy = Object.values(uploading).some(Boolean)
  const [failedDocs, setFailedDocs] = useState<Partial<Record<DocType, boolean>>>({})
  const docsReady = !!docs.data && !docsBusy && Object.keys(missingDocuments(docIds, failedDocs)).length === 0
  const reviewed = useRef<DocIds>({}) // the photos shown on the review step

  // Start the form once the server has said there is one to fill in. Set during
  // render (not in an effect) so it happens once, before anything is drawn.
  if (!form && mine.data && !locked && !mine.isFetching) {
    setForm(submission ? toForm(submission) : emptyForm())
  }

  // Losing a long form to an accidental refresh or back-swipe is painful on a phone.
  const dirty = editing && !!form && !!(form.first_name || form.aadhaar || form.permanent_address)
  useEffect(() => {
    if (!dirty) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  const set = <K extends keyof EsiFormData>(key: K, value: EsiFormData[K]) => {
    setForm((f) => f && { ...f, [key]: value })
    setErrors((e) => { const next = { ...e }; delete next[key]; return next })
  }
  const setMember = (i: number, key: keyof FamilyMember, value: string) => {
    setForm((f) => f && { ...f, family: f.family.map((m, n) => (n === i ? { ...m, [key]: value } : m)) })
    setErrors((e) => { const next = { ...e }; delete next[`family.${i}.${key}`]; return next })
  }

  const showErrors = (found: EsiErrors) => {
    setErrors(found)
    setStep('edit')
    // After React has drawn the messages, bring the first one into view.
    setTimeout(() => {
      const first = document.querySelector('[data-field] [role=alert]')?.closest('[data-field]')
      first?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 0)
  }

  const review = () => {
    if (!form) return
    const clean = normaliseForm(form)
    setForm(clean)
    if (docsBusy) return setProblem(bi(TEXT.docs_busy))
    const found = { ...validateForm(clean), ...missingDocuments(docIds, failedDocs) }
    if (Object.keys(found).length) return showErrors(found)
    reviewed.current = docIds
    setErrors({})
    setProblem(null)
    setStep('review')
    window.scrollTo(0, 0)
  }

  // Back to the labour list, which says that the form was saved. Nothing about
  // the labourer is put in the address or the browser history.
  const saved = () => {
    queryClient.invalidateQueries({ queryKey: ['esi-reports'] })
    navigate('/esi', { replace: true, state: { saved: true } })
  }

  // The reply was lost. Ask the server what it holds before allowing another try.
  const checkOutcome = async () => {
    setBusy(true)
    try {
      const now = await fetchMyEsiForm(formId)
      if (now.submission?.status === 'submitted' && now.submission.last_request_id === requestId.current) {
        saved()
      } else {
        setNeedsCheck(false)
        setProblem(bi(TEXT.not_saved))
      }
    } catch {
      setNeedsCheck(true)
      setProblem(bi(TEXT.unknown))
    } finally {
      setBusy(false)
    }
  }

  const submit = async () => {
    if (!form || sending.current || needsCheck) return
    sending.current = true
    setBusy(true)
    setProblem(null)
    try {
      // Another tab may have replaced a photo since it was reviewed.
      const now = (await docs.refetch()).data
      if (now && DOC_TYPES.some((t) => held(now, t)?.id !== reviewed.current[t])) {
        setProblem(bi(TEXT.docs_changed))
        setStep('edit')
        return
      }
      await submitEsiForm(formId, requestId.current, normaliseForm(form), uanRemoved)
      saved()
    } catch (e) {
      const err = e instanceof EsiError ? e : new EsiError({ message: String(e) })
      if (err.field === 'duplicate') {
        setProblem(err.message)
        setForm(null)
        await mine.refetch()
      } else if (err.field === 'stale') {
        setProblem(err.message)
        requestId.current = newRequestId()
      } else if (err.code === 'P0001') {
        // The server refused a value: show it on its field.
        const [en, hi = ''] = err.message.split(' / ')
        setProblem(err.message)
        showErrors({ [err.field]: [en, hi] })
      } else if (err.code === '42501') {
        setProblem(err.message)
        queryClient.invalidateQueries({ queryKey: ['esi-access'] })
      } else {
        await checkOutcome()
      }
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  const input = (key: keyof EsiFormData & string, props: React.ComponentProps<'input'> = {}) => (
    <Input
      id={key}
      value={form![key] as string}
      onChange={(e) => set(key, e.target.value as never)}
      aria-invalid={!!errors[key]}
      aria-describedby={errors[key] ? `${key}-error` : undefined}
      className="h-11 bg-white text-base"
      autoComplete="off"
      {...props}
    />
  )

  const photo = (type: DocType) => (
    <EsiDocumentUpload formId={formId} type={type} current={held(docs.data, type)} error={errors[`document.${type}`]}
      onBusy={(t, b) => setUploading((u) => (!!u[t] === b ? u : { ...u, [t]: b }))}
      onFailed={(t, f) => setFailedDocs((u) => (!!u[t] === f ? u : { ...u, [t]: f }))}
      onChanged={async () => {
        const { data } = await docs.refetch()
        setErrors((e) => { const next = { ...e }; delete next[`document.${type}`]; return next })
        return held(data, type)?.id
      }}
      onRemoved={setUanRemoved} canRestore={type === 'uan_screenshot' && uanRemoved && !!docs.data?.[type]} />
  )

  // Text inputs, not type="number": leading zeros and long values survive, and
  // Hindi digits are turned into standard ones as they are typed.
  const digits = (key: 'mobile' | 'aadhaar' | 'uan' | 'bank_account') =>
    input(key, { inputMode: 'numeric', onChange: (e) => set(key, toStandardDigits(e.target.value)) })

  const date = (id: string, value: string, onChange: (v: string) => void, invalid: boolean, max?: string) => (
    <>
      <Input id={id} type="date" value={value} max={max} min="1900-01-01" aria-invalid={invalid}
        onChange={(e) => onChange(e.target.value)} className="h-11 bg-white text-base" />
      {value && <p className="mt-1 text-xs text-stone-500">DD-MM-YYYY: {formatDate(value)}</p>}
    </>
  )

  return (
    <div className="min-h-screen bg-amber-50">
      <header className="bg-white border-b border-gray-100 px-4 py-3">
        <div className="max-w-2xl mx-auto flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => navigate('/esi')} aria-label={bi(TEXT.labour_list)}>
            <ArrowLeft size={14} />
          </Button>
          <h1 className="font-semibold text-stone-800">{bi(TEXT.formTitle)}</h1>
        </div>
      </header>

      <main className="max-w-2xl mx-auto px-4 py-4 space-y-3">
        <section data-testid="esi-notice" aria-labelledby="esi-notice-title"
          className="space-y-1.5 rounded-xl border border-gray-200 bg-white p-4 text-xs text-stone-600">
          <h2 id="esi-notice-title" className="text-sm font-semibold text-stone-800">{bi(TEXT.notice_title)}</h2>
          {[TEXT.notice_purpose, TEXT.notice_documents, TEXT.notice_access, TEXT.notice_contact].map((t) => (
            <p key={t[0]}>{t[0]}<br /><span lang="hi">{t[1]}</span></p>
          ))}
        </section>

        {problem && (
          <div role="alert" className="rounded-xl border border-red-200 bg-white p-4 text-sm text-red-700">
            {problem}
            {needsCheck && (
              <Button size="sm" variant="outline" className="mt-2 block" onClick={checkOutcome} disabled={busy}>
                {bi(TEXT.check_status)}
              </Button>
            )}
          </div>
        )}

        {mine.isLoading ? (
          <p className="py-10 text-center text-sm text-stone-400">{bi(TEXT.loading)}...</p>
        ) : !mine.data ? (
          <div role="alert" className="rounded-xl border border-red-200 bg-white p-6 text-sm text-red-700">
            {bi(TEXT.load_failed)}{' '}
            <button className="underline" onClick={() => mine.refetch()}>{bi(TEXT.retry)}</button>
          </div>
        ) : locked && submission ? (
          <>
            <p className="rounded-xl border border-amber-200 bg-white p-4 text-sm text-stone-600">
              {bi(TEXT.submitted_on)}: <strong>{istDay(submission.submitted_at)}</strong>
              <br />{bi(TEXT.read_only)}
            </p>
            <EsiDetails data={submission}
              renderDocument={(t) => <EsiDocumentView id={submission.documents?.[t]} name={DOCUMENTS[t].name} />} />
          </>
        ) : !form ? null : step === 'review' ? (
          <>
            <h2 className="text-sm font-semibold text-stone-800">{bi(TEXT.review_title)}</h2>
            <EsiDetails data={form}
              renderDocument={(t) => <EsiDocumentView id={reviewed.current[t]} name={DOCUMENTS[t].name} />} />
            <p className="text-sm font-medium text-amber-900">{bi(TEXT.submit_warning)}</p>
            <div className="space-y-2">
              <Button className="h-auto min-h-12 w-full whitespace-normal bg-amber-800 py-2 text-base hover:bg-amber-700"
                onClick={submit} disabled={busy || needsCheck || !docsReady}>
                {busy && <Loader2 size={16} className="mr-2 animate-spin" />}
                {bi(busy ? TEXT.submitting : TEXT.submit)}
              </Button>
              <Button variant="outline" className="h-11 w-full bg-white" onClick={() => setStep('edit')} disabled={busy || needsCheck}>
                {bi(TEXT.edit)}
              </Button>
            </div>
          </>
        ) : (
          <form noValidate className="space-y-3" onSubmit={(e) => { e.preventDefault(); review() }}>
            {submission?.status === 'reopened' && (
              <p className="rounded-xl border border-amber-300 bg-amber-100 p-4 text-sm text-amber-900">
                {bi(TEXT.reopened)}
                {submission.reopen_reason && (
                  <span data-testid="esi-reason" className="mt-2 block break-words"><strong>{bi(TEXT.reason)}:</strong> {submission.reopen_reason}</span>
                )}
              </p>
            )}
            <p className="text-sm font-medium text-stone-700">{bi(TEXT.labour_hint)}</p>
            <p className="text-xs text-stone-500">{bi(TEXT.write_hint)}</p>
            {docs.isError && (
              <p role="alert" className="rounded-xl border border-red-200 bg-white p-4 text-sm text-red-700">
                {bi(TEXT.load_failed)}{' '}
                <button type="button" className="underline" onClick={() => docs.refetch()}>{bi(TEXT.retry)}</button>
              </p>
            )}

            <section className="space-y-4 rounded-xl border border-amber-100 bg-white p-4">
              <h2 className="text-sm font-semibold text-amber-900">{bi(TEXT.personal)}</h2>
              <Field id="first_name" name={TEXT.first_name} error={errors.first_name}>{input('first_name')}</Field>
              <Field id="middle_name" name={TEXT.middle_name} error={errors.middle_name} hint={TEXT.middle_hint} optional>{input('middle_name')}</Field>
              <Field id="last_name" name={TEXT.last_name} error={errors.last_name}>
                {input('last_name', { disabled: form.no_surname })}
                <label className="mt-2 flex items-center gap-3 text-sm text-stone-700">
                  <input type="checkbox" className="h-5 w-5 accent-amber-800" checked={form.no_surname}
                    onChange={(e) => {
                      set('no_surname', e.target.checked)
                      if (e.target.checked) set('last_name', '')
                    }} />
                  {bi(TEXT.no_surname)}
                </label>
              </Field>
              <Field id="date_of_joining" name={TEXT.date_of_joining} error={errors.date_of_joining}>
                {date('date_of_joining', form.date_of_joining, (v) => set('date_of_joining', v), !!errors.date_of_joining)}
              </Field>
              <Field id="date_of_birth" name={TEXT.date_of_birth} error={errors.date_of_birth}>
                {date('date_of_birth', form.date_of_birth, (v) => set('date_of_birth', v), !!errors.date_of_birth, todayIst())}
              </Field>
              <Field id="mobile" name={TEXT.mobile} error={errors.mobile}>{digits('mobile')}</Field>
              <Field id="permanent_address" name={TEXT.permanent_address} error={errors.permanent_address}>
                <textarea id="permanent_address" rows={3} value={form.permanent_address} className={`${control} h-auto py-2`}
                  aria-invalid={!!errors.permanent_address}
                  onChange={(e) => {
                    set('permanent_address', e.target.value)
                    if (form.same_address) set('current_address', e.target.value)
                  }} />
              </Field>
              <label className="flex items-center gap-3 text-sm text-stone-700">
                <input type="checkbox" className="h-5 w-5 accent-amber-800" checked={form.same_address}
                  onChange={(e) => {
                    set('same_address', e.target.checked)
                    if (e.target.checked) set('current_address', form.permanent_address)
                  }} />
                {bi(TEXT.same_address)}
              </label>
              <Field id="current_address" name={TEXT.current_address} error={errors.current_address}>
                <textarea id="current_address" rows={3} value={form.current_address} disabled={form.same_address}
                  className={`${control} h-auto py-2 disabled:bg-stone-100`} aria-invalid={!!errors.current_address}
                  onChange={(e) => set('current_address', e.target.value)} />
              </Field>
              <Field id="gender" name={TEXT.gender} error={errors.gender}>
                <Choice id="gender" value={form.gender} options={GENDERS} invalid={!!errors.gender} onChange={(v) => set('gender', v)} />
              </Field>
              <Field id="marital_status" name={TEXT.marital_status} error={errors.marital_status}>
                <Choice id="marital_status" value={form.marital_status} options={MARITAL_STATUSES} invalid={!!errors.marital_status} onChange={(v) => set('marital_status', v)} />
              </Field>
              <Field id="aadhaar" name={TEXT.aadhaar} error={errors.aadhaar}>{digits('aadhaar')}</Field>
              {photo('aadhaar_front')}
              {photo('aadhaar_back')}
              <Field id="pan" name={TEXT.pan} error={errors.pan}>{input('pan', { autoCapitalize: 'characters' })}</Field>
              {photo('pan_front')}
            </section>

            <section data-testid="esi-uan" className="space-y-4 rounded-xl border border-amber-100 bg-white p-4">
              <h2 className="text-sm font-semibold text-amber-900">{bi(TEXT.uan_section)}</h2>
              <Field id="uan" name={TEXT.uan} error={errors.uan}>{digits('uan')}</Field>
              {photo('uan_screenshot')}
            </section>

            <section className="space-y-4 rounded-xl border border-amber-100 bg-white p-4">
              <h2 className="text-sm font-semibold text-amber-900">{bi(TEXT.bank)}</h2>
              <Field id="bank_account" name={TEXT.bank_account} error={errors.bank_account}>{digits('bank_account')}</Field>
              <Field id="ifsc" name={TEXT.ifsc} error={errors.ifsc}>{input('ifsc', { autoCapitalize: 'characters' })}</Field>
              {photo('bank_passbook')}
            </section>

            <section className="space-y-4 rounded-xl border border-amber-100 bg-white p-4">
              <h2 className="text-sm font-semibold text-amber-900">{bi(TEXT.family)}</h2>
              <p data-testid="esi-family-hint" className="rounded-md bg-amber-50 p-3 text-sm text-stone-700">{bi(TEXT.family_hint)}</p>
              {errors.family && <p role="alert" className="text-xs text-red-600">{bi(errors.family)}</p>}
              {form.family.length === 0 && <p className="text-sm text-stone-400">{bi(TEXT.no_members)}</p>}
              {form.family.map((m, i) => (
                <fieldset key={i} data-testid="esi-member" className="space-y-3 rounded-lg border border-gray-200 p-3">
                  <legend className="px-1 text-xs font-semibold text-stone-600">{bi(TEXT.member)} {i + 1}</legend>
                  {(['first_name', 'middle_name', 'last_name'] as const).map((k) => (
                    <Field key={k} id={`family.${i}.${k}`} name={k === 'middle_name' ? TEXT.member_middle_name : TEXT[k]}
                      error={errors[`family.${i}.${k}`]} optional={k !== 'first_name'}>
                      <Input id={`family.${i}.${k}`} value={m[k]} autoComplete="off" className="h-11 bg-white text-base"
                        aria-invalid={!!errors[`family.${i}.${k}`]} onChange={(e) => setMember(i, k, e.target.value)} />
                    </Field>
                  ))}
                  <Field id={`family.${i}.date_of_birth`} name={TEXT.date_of_birth} error={errors[`family.${i}.date_of_birth`]}>
                    {date(`family.${i}.date_of_birth`, m.date_of_birth, (v) => setMember(i, 'date_of_birth', v), !!errors[`family.${i}.date_of_birth`], todayIst())}
                  </Field>
                  <Field id={`family.${i}.relationship`} name={TEXT.relationship} error={errors[`family.${i}.relationship`]}>
                    <Choice id={`family.${i}.relationship`} value={m.relationship} options={RELATIONSHIPS}
                      invalid={!!errors[`family.${i}.relationship`]} onChange={(v) => setMember(i, 'relationship', v)} />
                  </Field>
                  <Button type="button" variant="ghost" size="sm" className="text-red-600 hover:text-red-700"
                    onClick={() => { set('family', form.family.filter((_, n) => n !== i)); setErrors({}) }}>
                    <Trash2 size={14} className="mr-1.5" /> {bi(TEXT.remove)}
                  </Button>
                </fieldset>
              ))}
              <Button type="button" variant="outline" className="h-auto min-h-11 w-full whitespace-normal py-2" onClick={() => set('family', [...form.family, emptyMember()])}>
                <Plus size={16} className="mr-1.5" /> {bi(TEXT.add_member)}
              </Button>
            </section>

            {Object.keys(errors).length > 0 && (
              <p role="alert" className="text-sm text-red-600">{bi(TEXT.fix_errors)}</p>
            )}
            <Button type="submit" className="h-11 w-full bg-amber-800 hover:bg-amber-700">{bi(TEXT.review)}</Button>
          </form>
        )}
      </main>
    </div>
  )
}
