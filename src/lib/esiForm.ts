// ESI form: bilingual wording, normalisation and validation.
//
// The same rules are enforced again by public.esi_submit()
// (supabase/sql/20261231120000_esi_labour.sql), which is the authority. Keep
// the two in step; src/lib/esi.test.ts holds the cases both must agree on.

/** [English, Hindi]. Every label and message is shown in both. */
export type Bi = readonly [string, string]

export const bi = ([en, hi]: Bi) => `${en} / ${hi}`

export const TEXT = {
  formTitle: ['ESI Form', 'ईएसआई फ़ॉर्म'],
  labourTitle: ['Labour Management', 'श्रमिक प्रबंधन'],
  add_labour: ['Add Labour', 'श्रमिक जोड़ें'],
  total_labour: ['Total Labourers', 'कुल श्रमिक'],
  submitted: ['Submitted', 'जमा हो गया'],
  correction: ['Correction Required', 'सुधार आवश्यक'],
  search_labour: ['Search by labour name', 'श्रमिक के नाम से खोजें'],
  view_details: ['View Details', 'विवरण देखें'],
  no_labour: ['No labourers added yet', 'अभी कोई श्रमिक नहीं जोड़ा गया'],
  no_match: ['No labourer matches this search', 'इस खोज से कोई श्रमिक नहीं मिला'],
  reason: ['What to correct', 'क्या सुधारना है'],
  unfinished: ['Unfinished form', 'अधूरा फ़ॉर्म'],
  unfinished_hint: [
    'Photos were uploaded but the form was not submitted. The typed details were not saved.',
    'फोटो अपलोड हुई थीं लेकिन फ़ॉर्म जमा नहीं हुआ। लिखी हुई जानकारी सेव नहीं हुई।',
  ],
  photos: ['Photos', 'फोटो'],
  started_on: ['Started on', 'शुरू करने की तारीख'],
  continue: ['Continue', 'जारी रखें'],
  discard: ['Delete photos', 'फोटो हटाएँ'],
  discard_confirm: ['Delete the photos of this unfinished form?', 'क्या इस अधूरे फ़ॉर्म की फोटो हटानी हैं?'],
  earlier: ['Earlier form', 'पुराना फ़ॉर्म'],
  earlier_hint: [
    'Sent before labour forms were introduced. It is not counted as a labourer until an administrator confirms whose details it holds.',
    'यह फ़ॉर्म श्रमिक फ़ॉर्म शुरू होने से पहले भेजा गया था। जब तक एडमिन पुष्टि न करे कि इसमें किसकी जानकारी है, इसे श्रमिक में नहीं गिना जाएगा।',
  ],
  labour_hint: [
    'Enter the details of the labourer, not your own.',
    'श्रमिक की जानकारी लिखें, अपनी नहीं।',
  ],
  family_hint: [
    'Enter the complete name of each family member exactly as it is in their official documents.',
    'परिवार के हर सदस्य का पूरा नाम वैसा ही लिखें जैसा उनके सरकारी दस्तावेज़ों में है।',
  ],
  labour_list: ['Labour list', 'श्रमिक सूची'],
  personal: ['Personal Details', 'व्यक्तिगत जानकारी'],
  uan_section: ['UAN Details', 'यूएएन विवरण'],
  bank: ['Bank Details', 'बैंक विवरण'],
  family: ['Family Details', 'परिवार का विवरण'],
  first_name: ['First Name', 'पहला नाम'],
  middle_name: ['Middle Name (Father/Husband Name)', 'मध्य नाम (पिता/पति का नाम)'],
  member_middle_name: ['Middle Name', 'मध्य नाम'],
  last_name: ['Last Name', 'उपनाम'],
  no_surname: ['No surname', 'उपनाम नहीं है'],
  date_of_joining: ['Date of Joining', 'नियुक्ति की तिथि'],
  date_of_birth: ['Date of Birth', 'जन्म तिथि'],
  mobile: ['Mobile Number', 'मोबाइल नंबर'],
  permanent_address: ['Permanent Address', 'स्थायी पता'],
  current_address: ['Current Address', 'वर्तमान पता'],
  same_address: ['Same as permanent address', 'स्थायी पते के समान'],
  gender: ['Gender', 'लिंग'],
  marital_status: ['Marital Status', 'वैवाहिक स्थिति'],
  aadhaar: ['Aadhaar Number', 'आधार नंबर'],
  pan: ['PAN Number', 'पैन नंबर'],
  uan: ['UAN Number', 'यूएएन नंबर'],
  bank_account: ['Bank Account Number', 'बैंक खाता संख्या'],
  ifsc: ['IFSC Code', 'आईएफएससी कोड'],
  relationship: ['Relationship', 'संबंध'],
  member: ['Family Member', 'परिवार का सदस्य'],
  add_member: ['Add Family Member', 'परिवार का सदस्य जोड़ें'],
  remove: ['Remove', 'हटाएँ'],
  no_members: ['No family members added', 'परिवार का कोई सदस्य नहीं जोड़ा गया'],
  middle_hint: [
    "Enter the father's or husband's name if it is part of the labourer's registered name.",
    'यदि पिता या पति का नाम श्रमिक के दर्ज नाम का हिस्सा है, तो वह लिखें।',
  ],
  optional: ['Optional', 'वैकल्पिक'],
  select: ['Select', 'चुनें'],
  write_hint: ['You can write in English or Hindi.', 'आप अंग्रेज़ी या हिंदी में लिख सकते हैं।'],
  // Data-use notice. The wording needs the company's approval before release.
  notice_title: ["How the labourer's information is used", 'श्रमिक की जानकारी का उपयोग कैसे होता है'],
  notice_purpose: [
    'Hagerstone collects these details, including Aadhaar, PAN, UAN, bank and family details, for ESI (Employees’ State Insurance) registration and the related records. Please explain this to the labourer before you fill in the form.',
    'हैगरस्टोन यह जानकारी (आधार, पैन, यूएएन, बैंक और परिवार के विवरण सहित) ईएसआई (कर्मचारी राज्य बीमा) पंजीकरण और उससे जुड़े रिकॉर्ड के लिए लेता है। फ़ॉर्म भरने से पहले श्रमिक को यह ज़रूर बताएँ।',
  ],
  notice_access: [
    'A submitted form can be seen by you, and seen and downloaded by ESI administrators and by people given ESI Access. When they open the details, download them or reopen the form, it is recorded.',
    'जमा किया गया फ़ॉर्म आप देख सकते हैं, और ईएसआई एडमिन तथा ईएसआई एक्सेस वाले लोग देख और डाउनलोड कर सकते हैं। उनके द्वारा विवरण खोलना, डाउनलोड करना और फ़ॉर्म दोबारा खोलना दर्ज किया जाता है।',
  ],
  notice_contact: [
    'For questions or corrections, contact HR or Finance.',
    'किसी प्रश्न या सुधार के लिए एचआर या फ़ाइनेंस से संपर्क करें।',
  ],
  notice_documents: [
    'You also upload photos of the labourer’s Aadhaar card, PAN card and bank passbook, and if you wish a UAN screenshot, so that Finance can check these details. They are stored privately, can be opened only by you, ESI administrators and people given ESI Access, and each opening is recorded. They are not read by any automatic system.',
    'आप श्रमिक के आधार कार्ड, पैन कार्ड और बैंक पासबुक की फोटो, और चाहें तो यूएएन का स्क्रीनशॉट भी अपलोड करते हैं ताकि फ़ाइनेंस इन विवरणों की जाँच कर सके। इन्हें निजी रूप से रखा जाता है, केवल आप, ईएसआई एडमिन और ईएसआई एक्सेस वाले लोग खोल सकते हैं, और हर बार खोलना दर्ज होता है। कोई स्वचालित सिस्टम इन्हें नहीं पढ़ता।',
  ],
  take_photo: ['Take photo', 'फोटो खींचें'],
  choose_photo: ['Choose from gallery or computer', 'गैलरी या कंप्यूटर से चुनें'],
  replace_photo: ['Replace', 'बदलें'],
  uploading: ['Uploading', 'अपलोड हो रहा है'],
  preparing: ['Preparing photo', 'फोटो तैयार हो रही है'],
  uploaded: ['Uploaded', 'अपलोड हो गया'],
  not_uploaded: ['Not uploaded', 'अपलोड नहीं हुआ'],
  enlarge: ['Tap to enlarge', 'बड़ा देखने के लिए दबाएँ'],
  unavailable: ['The photo could not be shown', 'फोटो दिखाई नहीं जा सकी'],
  zoom_in: ['Zoom in', 'बड़ा करें'],
  zoom_out: ['Zoom out', 'छोटा करें'],
  rotate: ['Rotate', 'घुमाएँ'],
  docs_busy: ['Please wait for the photos to finish uploading', 'कृपया फोटो अपलोड पूरा होने दें'],
  docs_changed: [
    'Your photos changed. Please check them again before you submit.',
    'आपकी फोटो बदल गई हैं। जमा करने से पहले इन्हें फिर से जाँचें।',
  ],
  file_type: ['Choose a JPG or PNG photo', 'JPG या PNG फोटो चुनें'],
  file_size: ['The photo is too large (more than 5 MB)', 'फोटो बहुत बड़ी है (5 MB से अधिक)'],
  file_unreadable: ['This photo could not be opened', 'यह फोटो खोली नहीं जा सकी'],
  upload_failed: ['The upload failed. Please try again', 'अपलोड नहीं हो सका। फिर कोशिश करें'],
  required: ['Required', 'अनिवार्य'],
  keep_photo: ['Keep the earlier photo', 'पहले वाली फोटो रखें'],
  review: ['Review', 'जाँच करें'],
  review_title: ['Check the details before you submit', 'जमा करने से पहले जानकारी जाँचें'],
  edit: ['Edit', 'बदलें'],
  submit: ['Final Submit', 'अंतिम रूप से जमा करें'],
  submit_warning: [
    'After you submit, you cannot change these details.',
    'जमा करने के बाद आप यह जानकारी बदल नहीं सकते।',
  ],
  submitting: ['Submitting', 'जमा हो रहा है'],
  retry: ['Try again', 'फिर कोशिश करें'],
  check_status: ['Check status', 'स्थिति जाँचें'],
  loading: ['Loading', 'लोड हो रहा है'],
  dashboard: ['Dashboard', 'डैशबोर्ड'],
  success: ['The ESI form has been submitted', 'ईएसआई फ़ॉर्म जमा हो गया है'],
  submitted_on: ['Submitted on', 'जमा करने की तारीख'],
  read_only: [
    'This form is read-only. To correct something, ask Finance or an ESI administrator to reopen it.',
    'इस फ़ॉर्म को बदला नहीं जा सकता। सुधार के लिए फ़ाइनेंस या ईएसआई एडमिन से इसे दोबारा खोलने को कहें।',
  ],
  reopened: [
    'This form was reopened for correction. Correct the details and submit again.',
    'यह फ़ॉर्म सुधार के लिए दोबारा खोला गया है। जानकारी सुधारें और फिर से जमा करें।',
  ],
  fix_errors: ['Please correct the marked fields', 'कृपया निशान लगी जानकारी सुधारें'],
  load_failed: ['The form could not be loaded', 'फ़ॉर्म लोड नहीं हो सका'],
  not_saved: [
    'No reply from the server. We checked: the form is NOT saved yet. The details are still here. Please submit again.',
    'सर्वर से जवाब नहीं मिला। हमने जाँचा: फ़ॉर्म अभी जमा नहीं हुआ है। जानकारी यहीं है। कृपया फिर से जमा करें।',
  ],
  unknown: [
    'No reply from the server, and we could not check whether the form was saved. Check your internet, then tap "Check status". Do not close this page.',
    'सर्वर से जवाब नहीं मिला और हम जाँच नहीं सके कि फ़ॉर्म जमा हुआ या नहीं। इंटरनेट जाँचें, फिर "स्थिति जाँचें" दबाएँ। यह पेज बंद न करें।',
  ],
} as const satisfies Record<string, Bi>

export const DOC_TYPES = ['aadhaar_front', 'aadhaar_back', 'pan_front', 'uan_screenshot', 'bank_passbook'] as const
export type DocType = (typeof DOC_TYPES)[number]
/** A form can be sent without these. */
export const isOptionalDocument = (t: DocType) => t === 'uan_screenshot'
/** Document id of each kind that has a file. */
export type DocIds = Partial<Record<DocType, string>>

export const DOCUMENTS: Record<DocType, { name: Bi; hint: Bi }> = {
  aadhaar_front: {
    name: ['Aadhaar Card Front Photo', 'आधार कार्ड के आगे की फोटो'],
    hint: ['The whole card, clear and readable.', 'पूरा कार्ड, साफ़ और पढ़ने योग्य।'],
  },
  aadhaar_back: {
    name: ['Aadhaar Card Back Photo', 'आधार कार्ड के पीछे की फोटो'],
    hint: ['The whole card, clear and readable.', 'पूरा कार्ड, साफ़ और पढ़ने योग्य।'],
  },
  pan_front: {
    name: ['PAN Card Front Photo', 'पैन कार्ड के आगे की फोटो'],
    hint: ['The whole card, clear and readable.', 'पूरा कार्ड, साफ़ और पढ़ने योग्य।'],
  },
  uan_screenshot: {
    name: ['UAN Screenshot', 'यूएएन स्क्रीनशॉट'],
    hint: ["The page that shows the labourer's name and UAN number.", 'वह पेज जिस पर श्रमिक का नाम और यूएएन नंबर दिखे।'],
  },
  bank_passbook: {
    name: ['Bank Passbook First Page Photo', 'बैंक पासबुक के पहले पेज की फोटो'],
    hint: [
      "The page that shows the account holder's name, account number and IFSC.",
      'वह पेज जिस पर खाताधारक का नाम, खाता संख्या और IFSC दिखे।',
    ],
  },
}

/** What stops the form going on: a required photo that is missing, or any whose latest choice failed. */
export const missingDocuments = (ids: DocIds, failed: Partial<Record<DocType, boolean>> = {}): EsiErrors =>
  Object.fromEntries(DOC_TYPES.filter((t) => (!ids[t] && !isOptionalDocument(t)) || failed[t]).map((t) => {
    const [en, hi] = DOCUMENTS[t].name
    return [`document.${t}`, (failed[t]
      ? [`The ${en} did not upload. Try again or choose another photo`, `${hi} अपलोड नहीं हुई। फिर कोशिश करें या दूसरी फोटो चुनें`]
      : [`Upload the ${en}`, `${hi} अपलोड करें`]) as Bi]
  }))

export const GENDERS = {
  male: ['Male', 'पुरुष'],
  female: ['Female', 'महिला'],
  other: ['Other', 'अन्य'],
} as const satisfies Record<string, Bi>

export const MARITAL_STATUSES = {
  single: ['Single', 'अविवाहित'],
  married: ['Married', 'विवाहित'],
  divorced: ['Divorced', 'तलाकशुदा'],
  widowed: ['Widowed', 'विधवा या विधुर'],
} as const satisfies Record<string, Bi>

export const RELATIONSHIPS = {
  father: ['Father', 'पिता'],
  mother: ['Mother', 'माता'],
  husband: ['Husband', 'पति'],
  wife: ['Wife', 'पत्नी'],
  son: ['Son', 'पुत्र'],
  daughter: ['Daughter', 'पुत्री'],
} as const satisfies Record<string, Bi>

export interface FamilyMember {
  first_name: string
  middle_name: string
  last_name: string
  date_of_birth: string // YYYY-MM-DD
  relationship: string
}

/** Every value is a string: identifiers must never become numbers. */
export interface EsiFormData {
  first_name: string
  middle_name: string
  last_name: string
  no_surname: boolean
  date_of_joining: string // YYYY-MM-DD
  date_of_birth: string // YYYY-MM-DD
  mobile: string
  permanent_address: string
  current_address: string
  same_address: boolean
  gender: string
  marital_status: string
  aadhaar: string
  pan: string
  uan: string
  bank_account: string
  ifsc: string
  family: FamilyMember[]
}

export const emptyMember = (): FamilyMember => ({
  first_name: '', middle_name: '', last_name: '', date_of_birth: '', relationship: '',
})

export const emptyForm = (): EsiFormData => ({
  first_name: '', middle_name: '', last_name: '', no_surname: false, date_of_joining: '', date_of_birth: '',
  mobile: '', permanent_address: '', current_address: '', same_address: false,
  gender: '', marital_status: '', aadhaar: '', pan: '', uan: '', bank_account: '', ifsc: '', family: [],
})

export const toStandardDigits = (v: string) => v.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x0966))

/** Aadhaar, mobile, account, PAN, UAN and IFSC: standard digits, no spaces or hyphens, upper case. */
export const normaliseCode = (v: string) => toStandardDigits(v).replace(/[ \t-]/g, '').toUpperCase()

// eslint-disable-next-line no-control-regex
const clean = (v: string) => v.replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim()

// Same list as esi.is_name() in the SQL: a name needs something besides these.
const NOT_LETTERS = new Set(' \t\r\n0123456789०१२३४५६७८९.,:;!?\'"`~@#$%^&*()-_=+[]{}<>|/\\।॥')
const isName = (v: string) => [...v].some((c) => !NOT_LETTERS.has(c))

export function normaliseForm(f: EsiFormData): EsiFormData {
  const permanent = clean(f.permanent_address)
  return {
    first_name: clean(f.first_name),
    middle_name: clean(f.middle_name),
    last_name: f.no_surname ? '' : clean(f.last_name),
    no_surname: f.no_surname,
    date_of_joining: f.date_of_joining,
    date_of_birth: f.date_of_birth,
    mobile: normaliseCode(f.mobile),
    permanent_address: permanent,
    current_address: f.same_address ? permanent : clean(f.current_address),
    same_address: f.same_address,
    gender: f.gender,
    marital_status: f.marital_status,
    aadhaar: normaliseCode(f.aadhaar),
    pan: normaliseCode(f.pan),
    uan: normaliseCode(f.uan),
    bank_account: normaliseCode(f.bank_account),
    ifsc: normaliseCode(f.ifsc),
    family: f.family.map((m) => ({
      first_name: clean(m.first_name),
      middle_name: clean(m.middle_name),
      last_name: clean(m.last_name),
      date_of_birth: m.date_of_birth,
      relationship: m.relationship,
    })),
  }
}

/** A real calendar date written YYYY-MM-DD. Compared as text, never through a time zone. */
export function isCalendarDate(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const t = new Date(Date.UTC(y, mo - 1, d))
  return y >= 1900 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
}

/** "1990-03-05" -> "05-03-1990". */
export function formatDate(v: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v ?? '')
  return m ? `${m[3]}-${m[2]}-${m[1]}` : ''
}

export const todayIst = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date())

/** Field path ("mobile", "family.0.relationship") -> bilingual message. */
export type EsiErrors = Record<string, Bi>

/** Expects the output of normaliseForm(). */
export function validateForm(f: EsiFormData, today = todayIst()): EsiErrors {
  const e: EsiErrors = {}
  const need = (key: string, ok: boolean, msg: Bi) => { if (!ok && !e[key]) e[key] = msg }
  const maxLength = (key: string, v: string, max: number) =>
    need(key, [...v].length <= max, ['This text is too long', 'यह जानकारी बहुत लंबी है'])

  need('first_name', !!f.first_name, ['Enter the first name', 'पहला नाम दर्ज करें'])
  need('first_name', isName(f.first_name), ['Enter a valid name', 'सही नाम दर्ज करें'])
  maxLength('first_name', f.first_name, 100)
  maxLength('middle_name', f.middle_name, 100)
  need('last_name', f.no_surname || !!f.last_name,
    ['Enter the last name, or tick "No surname"', 'उपनाम दर्ज करें, या "उपनाम नहीं है" चुनें'])
  need('last_name', f.no_surname || isName(f.last_name), ['Enter a valid name', 'सही नाम दर्ज करें'])
  maxLength('last_name', f.last_name, 100)

  const invalidDate: Bi = ['Enter a valid date', 'सही तारीख दर्ज करें']
  need('date_of_birth', isCalendarDate(f.date_of_birth), invalidDate)
  need('date_of_birth', f.date_of_birth < today, ['Date of birth must be in the past', 'जन्म तिथि आज से पहले की होनी चाहिए'])
  need('date_of_joining', isCalendarDate(f.date_of_joining), invalidDate)
  const nextYear = new Date(Date.parse(today) + 366 * 86_400_000).toISOString().slice(0, 10)
  need('date_of_joining', f.date_of_joining <= nextYear, ['Date of joining is too far in the future', 'नियुक्ति की तिथि बहुत आगे की है'])
  need('date_of_joining', !isCalendarDate(f.date_of_birth) || f.date_of_joining > f.date_of_birth,
    ['Date of joining must be after date of birth', 'नियुक्ति की तिथि जन्म तिथि के बाद होनी चाहिए'])

  need('mobile', /^[0-9]{10}$/.test(f.mobile), ['Mobile number must be 10 digits', 'मोबाइल नंबर 10 अंकों का होना चाहिए'])
  need('permanent_address', !!f.permanent_address, ['Enter the permanent address', 'स्थायी पता दर्ज करें'])
  maxLength('permanent_address', f.permanent_address, 500)
  need('current_address', !!f.current_address, ['Enter the current address', 'वर्तमान पता दर्ज करें'])
  maxLength('current_address', f.current_address, 500)
  need('gender', f.gender in GENDERS, ['Select the gender', 'लिंग चुनें'])
  need('marital_status', f.marital_status in MARITAL_STATUSES, ['Select the marital status', 'वैवाहिक स्थिति चुनें'])
  need('aadhaar', /^[0-9]{12}$/.test(f.aadhaar), ['Aadhaar number must be 12 digits', 'आधार नंबर 12 अंकों का होना चाहिए'])
  need('pan', !!f.pan, ['Enter the PAN number', 'पैन नंबर दर्ज करें'])
  need('pan', /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(f.pan), ['PAN must look like ABCDE1234F', 'पैन ABCDE1234F जैसा होना चाहिए'])
  need('uan', !!f.uan, ['Enter the UAN number', 'यूएएन नंबर दर्ज करें'])
  need('uan', /^[0-9]{12}$/.test(f.uan), ['UAN number must be exactly 12 digits', 'यूएएन नंबर ठीक 12 अंकों का होना चाहिए'])
  need('bank_account', !!f.bank_account, ['Enter the bank account number', 'बैंक खाता नंबर दर्ज करें'])
  need('bank_account', /^[0-9]{1,40}$/.test(f.bank_account),
    ['Bank account number must contain digits only', 'बैंक खाता संख्या में केवल अंक होने चाहिए'])
  need('ifsc', !!f.ifsc, ['Enter the bank IFSC code', 'बैंक का IFSC कोड दर्ज करें'])
  need('ifsc', /^[A-Z]{4}0[A-Z0-9]{6}$/.test(f.ifsc), ['IFSC must look like SBIN0001234', 'IFSC कोड SBIN0001234 जैसा होना चाहिए'])
  need('family', f.family.length <= 100, ['Too many family members', 'परिवार के सदस्य बहुत अधिक हैं'])

  f.family.forEach((m, i) => {
    const k = (name: string) => `family.${i}.${name}`
    need(k('first_name'), !!m.first_name, ["Enter the family member's first name", 'परिवार के सदस्य का पहला नाम दर्ज करें'])
    need(k('first_name'), isName(m.first_name), ['Enter a valid name', 'सही नाम दर्ज करें'])
    maxLength(k('first_name'), m.first_name, 100)
    maxLength(k('middle_name'), m.middle_name, 100)
    maxLength(k('last_name'), m.last_name, 100)
    need(k('date_of_birth'), isCalendarDate(m.date_of_birth), invalidDate)
    need(k('date_of_birth'), m.date_of_birth <= today, ['Date of birth cannot be in the future', 'जन्म तिथि आगे की नहीं हो सकती'])
    need(k('relationship'), m.relationship in RELATIONSHIPS, ['Select the relationship', 'संबंध चुनें'])
  })
  return e
}
