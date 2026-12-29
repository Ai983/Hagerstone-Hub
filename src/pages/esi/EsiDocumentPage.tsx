// Where the "View Document" links in the Excel file lead. The link holds only a
// random document id: a signed-in person still needs permission, which the
// server checks when the photo is asked for.
import { useNavigate, useParams } from 'react-router-dom'
import { Button } from '../../components/ui/button'
import { EsiDocumentView } from '../../components/esi/EsiDocumentView'
import { useAuth } from '../../hooks/useAuth'

export function EsiDocumentPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { employee, loading, status } = useAuth()

  if (loading) return null
  return (
    <div className="min-h-screen bg-amber-50 p-4">
      <main className="mx-auto max-w-md space-y-3 rounded-xl border border-gray-100 bg-white p-5">
        <h1 className="font-semibold text-stone-800">ESI Document / ईएसआई दस्तावेज़</h1>
        {status === 'anon' ? (
          <>
            <p className="text-sm text-stone-600">
              Sign in to the Hub, then open this link again. / हब में साइन इन करें, फिर यह लिंक दोबारा खोलें।
            </p>
            <Button onClick={() => navigate('/login')}>Sign in / साइन इन</Button>
          </>
        ) : !employee ? (
          <p className="text-sm text-red-600">This document is not available to you. / यह दस्तावेज़ आपके लिए उपलब्ध नहीं है।</p>
        ) : (
          <>
            <EsiDocumentView id={id} name={['Supporting document', 'सहायक दस्तावेज़']} />
            <p className="text-xs text-stone-500">
              If it cannot be shown, you no longer have access or it has been replaced. / यदि फोटो न दिखे, तो आपकी अनुमति नहीं है या इसे बदल दिया गया है।
            </p>
            <Button variant="outline" onClick={() => navigate('/dashboard')}>Dashboard / डैशबोर्ड</Button>
          </>
        )}
      </main>
    </div>
  )
}
