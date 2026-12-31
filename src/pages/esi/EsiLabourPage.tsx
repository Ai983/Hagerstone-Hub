// ESI for a supervisor ("ESI Form"): the labourers they have entered, each with
// a form of their own. The server returns only the caller's own.
import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, CheckCircle2, Eye, Pencil, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { useAuth } from '../../hooks/useAuth'
import { ESI_PRIVATE_QUERY, fetchMyLabour, istDay, type EsiMyLabour } from '../../lib/esi'
import { removeEsiDocument } from '../../lib/esiDocuments'
import { TEXT, bi, type Bi } from '../../lib/esiForm'

type Form = EsiMyLabour['forms'][number]

const card = 'rounded-xl border border-gray-100 bg-white p-4'

export function EsiLabourPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const { employee } = useAuth()
  const [search, setSearch] = useState('')
  const [removing, setRemoving] = useState<string | null>(null)
  const [saved] = useState(() => !!(location.state as { saved?: boolean } | null)?.saved)
  // Said once: a later reload or Back must not announce it again.
  useEffect(() => { if (saved) navigate('.', { replace: true, state: null }) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const labour = useQuery({
    queryKey: ['esi-my-labour', employee?.id],
    queryFn: fetchMyLabour,
    ...ESI_PRIVATE_QUERY,
    refetchOnWindowFocus: 'always',
  })
  const all = labour.data?.forms ?? []
  const forms = all.filter((f) => f.kind === 'labour')
  const earlier = all.filter((f) => f.kind !== 'labour')
  const unfinished = labour.data?.unfinished ?? []
  const q = search.trim().toLowerCase()
  const shown = forms.filter((f) => f.labour_name.toLowerCase().includes(q))

  const open = (id: string) => navigate(`/esi/form/${id}`)

  const discard = async (formId: string) => {
    if (!window.confirm(TEXT.discard_confirm.join('\n'))) return
    setRemoving(formId)
    try {
      await removeEsiDocument(formId)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      await labour.refetch()
      setRemoving(null)
    }
  }

  const stat = (name: Bi, value: number, tone: string) => (
    <div className={card}>
      <div className={`text-2xl font-semibold ${tone}`}>{value}</div>
      <div className="mt-1 text-xs text-stone-500">{name[0]}<br /><span lang="hi">{name[1]}</span></div>
    </div>
  )

  const row = (f: Form) => {
    const reopened = f.status === 'reopened'
    return (
      <li key={f.submission_id} data-testid="esi-labour" className={`${card} flex flex-wrap items-center gap-x-4 gap-y-2`}>
        <div className="min-w-0 flex-1 basis-48">
          <div className="break-words font-medium text-stone-800">{f.labour_name}</div>
          <div className="text-xs text-stone-500">{bi(TEXT.submitted_on)}: {istDay(f.submitted_at)}</div>
        </div>
        <Badge className={`border-transparent whitespace-normal ${reopened
          ? 'bg-amber-100 text-amber-800 hover:bg-amber-100' : 'bg-green-100 text-green-800 hover:bg-green-100'}`}>
          {bi(reopened ? TEXT.correction : TEXT.submitted)}
        </Badge>
        <Button size="sm" variant={reopened ? 'default' : 'outline'}
          className={`h-auto min-h-10 whitespace-normal ${reopened ? 'bg-amber-800 hover:bg-amber-700' : ''}`}
          onClick={() => open(f.submission_id)}>
          {reopened ? <Pencil size={14} className="mr-1.5" /> : <Eye size={14} className="mr-1.5" />}
          {bi(reopened ? TEXT.edit : TEXT.view_details)}
        </Button>
        {f.reopen_reason && (
          <p className="basis-full break-words rounded-md bg-amber-50 p-3 text-sm text-amber-900">
            <strong>{bi(TEXT.reason)}:</strong> {f.reopen_reason}
          </p>
        )}
      </li>
    )
  }

  return (
    <div className="min-h-screen bg-amber-50">
      <header className="border-b border-gray-100 bg-white px-4 py-3">
        <div className="mx-auto flex max-w-3xl items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => navigate('/dashboard')} aria-label={bi(TEXT.dashboard)}>
            <ArrowLeft size={14} />
          </Button>
          <h1 className="font-semibold text-stone-800">ESI – {bi(TEXT.labourTitle)}</h1>
        </div>
      </header>

      <main className="mx-auto max-w-3xl space-y-4 px-4 py-4">
        {saved && (
          <div role="status" className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
            <CheckCircle2 size={18} className="shrink-0" aria-hidden="true" /> {bi(TEXT.success)}
          </div>
        )}

        {labour.isLoading ? (
          <p className="py-10 text-center text-sm text-stone-400">{bi(TEXT.loading)}...</p>
        ) : labour.isError || !labour.data ? (
          <div role="alert" className="rounded-xl border border-red-200 bg-white p-6 text-sm text-red-700">
            {bi(TEXT.load_failed)}{' '}
            <button className="underline" onClick={() => labour.refetch()}>{bi(TEXT.retry)}</button>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2 sm:gap-3">
              {stat(TEXT.total_labour, forms.length, 'text-stone-800')}
              {stat(TEXT.submitted, forms.filter((f) => f.status === 'submitted').length, 'text-green-700')}
              {stat(TEXT.correction, forms.filter((f) => f.status === 'reopened').length, 'text-amber-800')}
            </div>

            <div className="flex flex-col gap-2 sm:flex-row">
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={bi(TEXT.search_labour)}
                aria-label={bi(TEXT.search_labour)} autoComplete="off" className="h-11 bg-white text-base sm:flex-1" />
              {/* The form's own id is made here, so its photos never mix with another labourer's. */}
              <Button className="h-11 bg-amber-800 text-base hover:bg-amber-700" onClick={() => open(crypto.randomUUID())}>
                <Plus size={16} className="mr-1.5" /> {bi(TEXT.add_labour)}
              </Button>
            </div>

            {shown.length > 0 ? <ul className="space-y-2">{shown.map(row)}</ul> : (
              <p className={`${card} py-8 text-center text-sm text-stone-400`}>{bi(forms.length ? TEXT.no_match : TEXT.no_labour)}</p>
            )}

            {unfinished.length > 0 && (
              <section data-testid="esi-unfinished" className="space-y-2">
                <h2 className="text-sm font-semibold text-stone-700">{bi(TEXT.unfinished)}</h2>
                <p className="text-xs text-stone-500">{bi(TEXT.unfinished_hint)}</p>
                {unfinished.map((u) => (
                  <div key={u.form_id} className={`${card} flex flex-wrap items-center gap-2`}>
                    <p className="flex-1 basis-48 text-sm text-stone-600">
                      {bi(TEXT.photos)}: {u.photos}<br />
                      <span className="text-xs text-stone-500">{bi(TEXT.started_on)}: {istDay(u.started_at)}</span>
                    </p>
                    <Button size="sm" variant="outline" className="min-h-10" disabled={removing === u.form_id} onClick={() => open(u.form_id)}>
                      {bi(TEXT.continue)}
                    </Button>
                    <Button size="sm" variant="ghost" className="min-h-10 text-red-600 hover:text-red-700"
                      disabled={removing === u.form_id} onClick={() => discard(u.form_id)}>
                      <Trash2 size={14} className="mr-1.5" /> {bi(TEXT.discard)}
                    </Button>
                  </div>
                ))}
              </section>
            )}

            {earlier.length > 0 && (
              <section data-testid="esi-earlier" className="space-y-2">
                <h2 className="text-sm font-semibold text-stone-700">{bi(TEXT.earlier)}</h2>
                <p className="text-xs text-stone-500">{bi(TEXT.earlier_hint)}</p>
                <ul className="space-y-2">{earlier.map(row)}</ul>
              </section>
            )}
          </>
        )}
      </main>
    </div>
  )
}
