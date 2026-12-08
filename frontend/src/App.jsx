import { useCallback, useEffect, useMemo, useState } from 'react'
import './App.css'
import { supabase } from './lib/superbase.js'

const CATEGORIES = [
  'Electronics',
  'Bags & wallets',
  'Keys',
  'Cards & IDs',
  'Clothing',
  'Books & stationery',
  'Accessories',
  'Other',
]
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const MAX_IMAGE_SIZE = 5 * 1024 * 1024
const REPORT_COLUMNS =
  'id,item_type,title,description,category,image_url,location,item_date,status,created_at'
const OWNER_TOKEN_PREFIX = 'findback-owner-'

const emptyForm = {
  title: '',
  category: '',
  description: '',
  item_date: new Date().toISOString().slice(0, 10),
  location: '',
  verification_question: '',
  verification_answer: '',
}

function readNotifications() {
  try {
    const saved = window.localStorage.getItem('findback-notifications')
    return saved ? JSON.parse(saved) : []
  } catch {
    return []
  }
}

function readOwnedReportIds() {
  try {
    return Array.from({ length: window.localStorage.length }, (_, index) =>
      window.localStorage.key(index),
    )
      .filter((key) => key?.startsWith(OWNER_TOKEN_PREFIX))
      .map((key) => key.slice(OWNER_TOKEN_PREFIX.length))
  } catch {
    return []
  }
}

function readOwnerToken(reportId) {
  try {
    return window.localStorage.getItem(`${OWNER_TOKEN_PREFIX}${reportId}`)
  } catch {
    return null
  }
}

function addNotification(message) {
  try {
    const notifications = readNotifications()
    const next = [
      { id: crypto.randomUUID(), message, createdAt: new Date().toISOString() },
      ...notifications,
    ].slice(0, 12)
    window.localStorage.setItem('findback-notifications', JSON.stringify(next))
    return next
  } catch {
    return []
  }
}

function tokenize(value = '') {
  return new Set(
    value
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((word) => word.length > 2),
  )
}

function overlap(left, right) {
  if (!left.size || !right.size) return 0
  const shared = [...left].filter((word) => right.has(word)).length
  return shared / new Set([...left, ...right]).size
}

function getMatchEvidence(lost, found) {
  const evidence = []
  if (lost.category?.toLowerCase() === found.category?.toLowerCase()) {
    evidence.push(`Same category · ${lost.category}`)
  }
  if (overlap(tokenize(lost.location), tokenize(found.location)) >= 0.2) {
    evidence.push('Location wording overlaps')
  }
  if (
    overlap(
      tokenize(`${lost.title} ${lost.description}`),
      tokenize(`${found.title} ${found.description}`),
    ) >= 0.1
  ) {
    evidence.push('Public description wording overlaps')
  }
  const lostDate = new Date(`${lost.item_date}T00:00:00`).getTime()
  const foundDate = new Date(`${found.item_date}T00:00:00`).getTime()
  const daysApart = Math.round(Math.abs(lostDate - foundDate) / 86_400_000)
  if (Number.isFinite(daysApart) && daysApart <= 30) {
    evidence.push(daysApart === 0 ? 'Reported on the same day' : `Dates ${daysApart} days apart`)
  }
  return evidence
}

function scorePair(first, second) {
  const lost = first.item_type === 'lost' ? first : second
  const found = first.item_type === 'found' ? first : second
  if (!lost || !found || lost.item_type === found.item_type) return null

  const textSimilarity = overlap(
    tokenize(`${lost.title} ${lost.description}`),
    tokenize(`${found.title} ${found.description}`),
  )
  const categorySimilarity =
    lost.category?.toLowerCase() === found.category?.toLowerCase() ? 1 : 0
  const locationSimilarity = overlap(tokenize(lost.location), tokenize(found.location))
  const dateDistance = Math.abs(
    new Date(`${lost.item_date}T00:00:00`).getTime() -
      new Date(`${found.item_date}T00:00:00`).getTime(),
  )
  const daysApart = dateDistance / 86_400_000
  const dateSimilarity = Number.isFinite(daysApart) ? Math.max(0, 1 - daysApart / 30) : 0
  const score = Math.round(
    textSimilarity * 55 +
      categorySimilarity * 20 +
      locationSimilarity * 15 +
      dateSimilarity * 10,
  )
  if (score < 30 || (textSimilarity < 0.1 && locationSimilarity < 0.2)) return null

  const reasons = []
  if (textSimilarity >= 0.15) reasons.push('the descriptions share details')
  if (categorySimilarity) reasons.push(`both are listed as ${lost.category}`)
  if (locationSimilarity >= 0.2) reasons.push('the locations are similar')
  if (daysApart <= 7) reasons.push('the dates are close')
  return {
    lost,
    found,
    confidence: score,
    reasoning: reasons.length
      ? `Possible match because ${reasons.join(', ')}.`
      : 'Some report details overlap; compare the items carefully.',
  }
}

function formatDate(value) {
  if (!value) return 'Date not provided'
  return new Date(`${value.slice(0, 10)}T00:00:00`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

function statusLabel(status) {
  return (
    {
      open: 'Open',
      matched: 'Potential match',
      claimed: 'Verified',
      returned: 'Returned',
      closed: 'Closed',
    }[status] || status
  )
}

function App() {
  const [reports, setReports] = useState([])
  const [matches, setMatches] = useState([])
  const [notifications, setNotifications] = useState(readNotifications)
  const [ownedReportIds, setOwnedReportIds] = useState(readOwnedReportIds)
  const [loading, setLoading] = useState(true)
  const [refreshError, setRefreshError] = useState('')
  const [workflowWarning, setWorkflowWarning] = useState('')
  const [matchesAvailable, setMatchesAvailable] = useState(false)
  const [activeTab, setActiveTab] = useState('all')
  const [search, setSearch] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [modalType, setModalType] = useState('')
  const [form, setForm] = useState(emptyForm)
  const [image, setImage] = useState(null)
  const [formError, setFormError] = useState('')
  const [formSuccess, setFormSuccess] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [imageUrls, setImageUrls] = useState({})
  const [imageWarning, setImageWarning] = useState('')
  const [verificationMatch, setVerificationMatch] = useState(null)
  const [verificationQuestion, setVerificationQuestion] = useState('')
  const [verificationAnswer, setVerificationAnswer] = useState('')
  const [verificationError, setVerificationError] = useState('')
  const [verificationNotice, setVerificationNotice] = useState('')
  const [verifying, setVerifying] = useState(false)
  const [savingStatus, setSavingStatus] = useState('')
  const [user, setUser] = useState(null)
  const [authChecking, setAuthChecking] = useState(true)
  const [authModalOpen, setAuthModalOpen] = useState(false)
  const [authEmail, setAuthEmail] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState('')
  const [authMessage, setAuthMessage] = useState('')

  const refresh = useCallback(async () => {
    setRefreshError('')
    const [reportResult, matchResult] = await Promise.all([
      supabase
        .from('public_items')
        .select(REPORT_COLUMNS)
        .order('created_at', { ascending: false })
        .limit(250),
      supabase
        .from('matches')
        .select('id,lost_item_id,found_item_id,confidence,reasoning,status,created_at')
        .order('created_at', { ascending: false })
        .limit(100),
    ])

    if (reportResult.error) {
      setRefreshError(`Could not load reports: ${reportResult.error.message}`)
      setReports([])
    } else {
      setReports(reportResult.data || [])
    }

    if (matchResult.error) {
      setMatches([])
      setMatchesAvailable(false)
      setWorkflowWarning(
        'Potential matches are not available yet. Apply the FindBack SQL workflow script in Supabase to enable them.',
      )
    } else {
      setMatches(matchResult.data || [])
      setMatchesAvailable(true)
      setWorkflowWarning('')
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    void Promise.resolve().then(refresh)
  }, [refresh])

  useEffect(() => {
    let active = true
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!active) return
      setUser(session?.user ?? null)
      setAuthChecking(false)
      if (session?.user) {
        setAuthModalOpen(false)
        setAuthError('')
        setAuthMessage('')
      }
    })

    supabase.auth
      .getSession()
      .then(({ data, error }) => {
        if (!active) return
        if (error) setAuthError(`Could not restore sign-in: ${error.message}`)
        setUser(data.session?.user ?? null)
        setAuthChecking(false)
      })
      .catch((error) => {
        if (!active) return
        setAuthError(
          `Could not restore sign-in: ${
            error instanceof Error ? error.message : 'Unexpected authentication error.'
          }`,
        )
        setAuthChecking(false)
      })

    return () => {
      active = false
      subscription.unsubscribe()
    }
  }, [])

  useEffect(() => {
    let active = true
    async function signImageUrls() {
      const entries = await Promise.all(
        reports
          .filter((report) => report.image_url)
          .map(async (report) => {
            if (report.image_url.startsWith('http')) {
              return [report.id, report.image_url]
            }
            const { data, error } = await supabase.storage
              .from('item-images')
              .createSignedUrl(report.image_url, 60 * 30)
            if (error) return [report.id, '']
            return [report.id, data.signedUrl]
          }),
      )
      if (!active) return
      setImageUrls(Object.fromEntries(entries))
      setImageWarning(
        entries.some(([, url]) => !url)
          ? 'Some private images cannot be displayed. Check the item-images read policy in the SQL workflow script.'
          : '',
      )
    }
    signImageUrls()
    return () => {
      active = false
    }
  }, [reports])

  const filteredReports = useMemo(() => {
    const normalizedSearch = search.trim().toLowerCase()
    return reports.filter((report) => {
      const matchesTab = activeTab === 'all' || report.item_type === activeTab
      const matchesCategory =
        categoryFilter === 'all' || report.category === categoryFilter
      const matchesSearch =
        !normalizedSearch ||
        [report.title, report.description, report.location, report.category]
          .filter(Boolean)
          .some((value) => value.toLowerCase().includes(normalizedSearch))
      return matchesTab && matchesCategory && matchesSearch
    })
  }, [activeTab, categoryFilter, reports, search])

  const reportById = useMemo(
    () => Object.fromEntries(reports.map((report) => [report.id, report])),
    [reports],
  )

  const campusPulse = useMemo(() => {
    const activeReports = reports.filter(
      (report) => !['closed', 'returned'].includes(report.status),
    ).length
    const returnedReports = reports.filter((report) => report.status === 'returned').length
    const potentialMatches = matches.filter((match) => match.status === 'pending').length
    const mostCommon = (field) => {
      const counts = new Map()
      reports.forEach((report) => {
        const value = report[field]?.trim()
        if (value) counts.set(value, (counts.get(value) || 0) + 1)
      })
      return [...counts.entries()].sort((left, right) => right[1] - left[1])[0] || null
    }
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const cadence = Array.from({ length: 7 }, (_, index) => {
      const day = new Date(today)
      day.setDate(today.getDate() - (6 - index))
      const nextDay = new Date(day)
      nextDay.setDate(day.getDate() + 1)
      const count = reports.filter((report) => {
        const createdAt = new Date(report.created_at).getTime()
        return createdAt >= day.getTime() && createdAt < nextDay.getTime()
      }).length
      return {
        date: day,
        label: day.toLocaleDateString(undefined, { weekday: 'short' }),
        count,
      }
    })
    return {
      activeReports,
      potentialMatches,
      returnedReports,
      leadingCategory: mostCommon('category'),
      leadingLocation: mostCommon('location'),
      cadence,
      cadencePeak: Math.max(1, ...cadence.map((day) => day.count)),
    }
  }, [matches, reports])

  function openReport(type) {
    setModalType(type)
    setForm({ ...emptyForm, item_date: new Date().toISOString().slice(0, 10) })
    setImage(null)
    setFormError('')
    setFormSuccess('')
  }

  function closeModal() {
    if (submitting) return
    setModalType('')
    setFormError('')
    setFormSuccess('')
  }

  function openAuthModal() {
    setAuthError('')
    setAuthMessage('')
    setAuthModalOpen(true)
  }

  function closeAuthModal() {
    if (authBusy) return
    setAuthModalOpen(false)
    setAuthError('')
    setAuthMessage('')
  }

  async function sendSignInLink(event) {
    event.preventDefault()
    setAuthError('')
    setAuthMessage('')
    const email = authEmail.trim().toLowerCase()
    if (!email) {
      setAuthError('Enter your email address to continue.')
      return
    }

    setAuthBusy(true)
    try {
      const { error } = await supabase.auth.signInWithOtp({
        email,
        options: { emailRedirectTo: window.location.origin },
      })
      if (error) throw error
      setAuthMessage(`A secure sign-in link was sent to ${email}. Open it to finish signing in.`)
    } catch (error) {
      setAuthError(
        error instanceof Error ? error.message : 'Could not send the sign-in link. Try again.',
      )
    } finally {
      setAuthBusy(false)
    }
  }

  async function signOut() {
    setAuthBusy(true)
    setAuthError('')
    try {
      const { error } = await supabase.auth.signOut()
      if (error) throw error
    } catch (error) {
      setAuthError(
        error instanceof Error ? error.message : 'Could not sign out. Try again.',
      )
    } finally {
      setAuthBusy(false)
    }
  }

  function onImageChange(event) {
    const file = event.target.files?.[0] || null
    if (file && !IMAGE_TYPES.includes(file.type)) {
      setImage(null)
      setFormError('Choose a JPG, PNG, or WebP image.')
      event.target.value = ''
      return
    }
    if (file && file.size > MAX_IMAGE_SIZE) {
      setImage(null)
      setFormError('Images must be 5 MB or smaller.')
      event.target.value = ''
      return
    }
    setImage(file)
    setFormError('')
  }

  async function submitReport(event) {
    event.preventDefault()
    setFormError('')
    setFormSuccess('')
    const title = form.title.trim()
    const description = form.description.trim()
    const location = form.location.trim()
    const question = form.verification_question.trim()
    const answer = form.verification_answer.trim()
    if (!title || !form.category || !description || !form.item_date || !location) {
      setFormError('Complete each required field before submitting.')
      return
    }
    if (description.length < 10) {
      setFormError('Add a little more detail to help people recognize the item.')
      return
    }
    if (question.length < 8 || answer.length < 2) {
      setFormError('Add a private verification question and its answer.')
      return
    }
    if (new Date(`${form.item_date}T00:00:00`) > new Date()) {
      setFormError('The report date cannot be in the future.')
      return
    }

    const newReportDraft = {
      item_type: modalType,
      title,
      category: form.category,
      description,
      item_date: form.item_date,
      location,
    }
    const possibleMatches = reports
      .filter((report) => report.status !== 'closed' && report.status !== 'returned')
      .map((report) => scorePair(newReportDraft, report))
      .filter((match) => match && match.confidence >= 28)
      .sort((left, right) => right.confidence - left.confidence)

    setSubmitting(true)
    let uploadedPath = ''
    let submitWarning = ''
    const ownerToken = `${crypto.randomUUID()}${crypto.randomUUID()}`
    try {
      if (image) {
        const safeName = image.name.replace(/[^a-zA-Z0-9._-]/g, '-')
        uploadedPath = `${crypto.randomUUID()}-${safeName}`
        const { error: uploadError } = await supabase.storage
          .from('item-images')
          .upload(uploadedPath, image, {
            cacheControl: '3600',
            contentType: image.type,
            upsert: false,
          })
        if (uploadError) throw new Error(`Image upload failed: ${uploadError.message}`)
      }

      const { data: insertedId, error: insertError } = await supabase.rpc(
        'create_item_report',
        {
          p_item_type: modalType,
          p_title: title,
          p_category: form.category,
          p_description: description,
          p_location: location,
          p_item_date: form.item_date,
          p_image_url: uploadedPath || null,
          p_private_details: JSON.stringify({ question, answer }),
          p_owner_token: ownerToken,
        },
      )
      if (insertError) throw new Error(`Report could not be saved: ${insertError.message}`)
      if (!insertedId) throw new Error('Report could not be saved: the database returned no report ID.')
      try {
        window.localStorage.setItem(`${OWNER_TOKEN_PREFIX}${insertedId}`, ownerToken)
        setOwnedReportIds((current) => [...new Set([...current, insertedId])])
      } catch {
        submitWarning = 'Report saved, but this browser could not store its private close-report token.'
      }
      const notificationsToAdd = []
      for (const match of possibleMatches.slice(0, 5)) {
        const { error: matchError } = await supabase.rpc('create_potential_match', {
          p_lost_item_id: modalType === 'lost' ? insertedId : match.lost.id,
          p_found_item_id: modalType === 'found' ? insertedId : match.found.id,
          p_confidence: match.confidence,
        })
        if (matchError) {
          submitWarning = `Your report was saved, but matching needs the FindBack SQL workflow script: ${matchError.message}`
          break
        }
        notificationsToAdd.push(
          `A potential match was found for “${title}” (${match.confidence}% confidence).`,
        )
      }
      notificationsToAdd.forEach(addNotification)
      if (notificationsToAdd.length) setNotifications(readNotifications())

      setFormSuccess(
        notificationsToAdd.length
          ? 'Report saved. We found a possible match and added it to the match list.'
          : 'Report saved successfully. We will compare it with new reports.',
      )
      await refresh()
      if (submitWarning) setWorkflowWarning(submitWarning)
      setTimeout(() => {
        setModalType('')
        setFormSuccess('')
      }, 1100)
    } catch (error) {
      let message = error instanceof Error ? error.message : 'Something went wrong.'
      if (uploadedPath) {
        const { error: cleanupError } = await supabase.storage
          .from('item-images')
          .remove([uploadedPath])
        if (cleanupError) {
          message += ` The uploaded image could not be removed: ${cleanupError.message}`
        }
      }
      setFormError(message)
    } finally {
      setSubmitting(false)
    }
  }

  async function closeReport(report) {
    const ownerToken = readOwnerToken(report.id)
    if (!ownerToken) {
      setRefreshError('This browser does not have the private token needed to close this report.')
      return
    }
    if (!window.confirm(`Close the report “${report.title}”?`)) return

    setSavingStatus(report.id)
    const { data, error } = await supabase.rpc('close_item_report', {
      p_item_id: report.id,
      p_owner_token: ownerToken,
    })
    setSavingStatus('')
    if (error) {
      setRefreshError(`Could not close this report: ${error.message}`)
      return
    }
    if (!data) {
      setRefreshError('The report could not be closed. The token may be invalid or the report is already resolved.')
      return
    }
    setNotifications(addNotification(`Report “${report.title}” was closed.`))
    await refresh()
  }

  async function beginVerification(match) {
    setVerificationError('')
    setVerificationNotice('')
    setVerificationAnswer('')
    setVerificationQuestion('')
    setVerificationMatch(match)
    const { data, error } = await supabase.rpc('get_verification_question', {
      p_match_id: match.id,
    })
    if (error) {
      setVerificationError(
        `Could not load the private verification question. Apply the SQL workflow script first. ${error.message}`,
      )
      return
    }
    setVerificationQuestion(data || '')
  }

  async function verifyOwnership(event) {
    event.preventDefault()
    if (!verificationMatch || !verificationQuestion || !verificationAnswer.trim()) return
    setVerificationError('')
    setVerificationNotice('')
    setVerifying(true)
    const { data, error } = await supabase.rpc('verify_item_ownership', {
      p_match_id: verificationMatch.id,
      p_question: verificationQuestion,
      p_answer: verificationAnswer.trim(),
    })
    setVerifying(false)
    if (error) {
      setVerificationError(error.message)
      return
    }
    if (!data) {
      setVerificationError(
        'That answer did not match the private item details. The attempt was recorded.',
      )
      return
    }
    const notice = 'Ownership answer verified. The match is now marked as verified.'
    setVerificationNotice(notice)
    setNotifications(addNotification(notice))
    await refresh()
  }

  async function markReturned(match) {
    if (!verificationQuestion || !verificationAnswer.trim()) {
      setVerificationError('Enter the verified answer again to confirm the return.')
      return
    }
    setSavingStatus(match.id)
    setVerificationError('')
    const { data, error } = await supabase.rpc('complete_item_return', {
      p_match_id: match.id,
      p_question: verificationQuestion,
      p_answer: verificationAnswer.trim(),
    })
    setSavingStatus('')
    if (error) {
      setVerificationError(error.message)
      return
    }
    if (!data) {
      setVerificationError('The answer could not be confirmed, so the return was not recorded.')
      return
    }
    const notice = 'Return recorded. Both reports are now marked returned.'
    setVerificationNotice(notice)
    setNotifications(addNotification(notice))
    await refresh()
  }

  const notificationCount = notifications.length

  return (
    <div className="app-shell">
      <header className="navbar">
        <a className="brand" href="#" aria-label="FindBack home">
          <span className="brand-mark" aria-hidden="true">F</span>
          <span>findback<span className="brand-period">.</span></span>
        </a>
        <nav className="nav-right" aria-label="Main navigation">
          <a href="#reports">Browse</a>
          <a href="#pulse">Campus Pulse</a>
          <a href="#matches">Matches</a>
          <a className="notification-link" href="#updates" aria-label={`${notificationCount} updates`}>
            Updates <span className="notification-count">{notificationCount}</span>
          </a>
        </nav>
        <div className="nav-actions">
          {user ? (
            <div className="account-control" aria-label={`Signed in as ${user.email}`}>
              <span className="account-email" title={user.email}>{user.email}</span>
              <button
                className="button button-small button-outline"
                disabled={authBusy}
                onClick={signOut}
              >
                {authBusy ? 'Signing out…' : 'Sign out'}
              </button>
            </div>
          ) : (
            <button
              className="button button-small button-outline"
              disabled={authChecking}
              onClick={openAuthModal}
            >
              {authChecking ? 'Checking…' : 'Sign in'}
            </button>
          )}
          <button className="button button-small button-outline" onClick={() => openReport('lost')}>Lost</button>
          <button className="button button-small" onClick={() => openReport('found')}>Found <span>↗</span></button>
        </div>
      </header>

      <main>
        <section className="hero">
          <div className="hero-copy">
            <div className="eyebrow"><span className="eyebrow-dot" /> A CAMPUS RECOVERY DESK</div>
            <h1>Find it.<br />Verify it.<br /><em>Bring it back.</em></h1>
            <p className="hero-description">
              Lost something between lectures? Found something on the way?
              Put the details in one place and help the right thing find its way home.
            </p>
            <div className="hero-actions">
              <button className="button" onClick={() => openReport('lost')}>Report a loss <span>↗</span></button>
              <button className="button button-outline" onClick={() => openReport('found')}>Log a find <span>↗</span></button>
            </div>
            <div className="trust-note"><span>◉</span> Verify ownership privately before anything is returned</div>
          </div>
          <aside className="hero-fieldnote" aria-label="Current campus report signals">
            <div className="fieldnote-topline"><span>FIELD NOTE / 01</span><span className="live-mark"><i /> LIVE DATA</span></div>
            <p className="fieldnote-title">A little more found.<br /><em>A little less lost.</em></p>
            <div className="fieldnote-stat">
              <strong>{loading || refreshError || !matchesAvailable ? '—' : campusPulse.potentialMatches}</strong>
              <span>{matchesAvailable && !refreshError ? <>open match signals<br />in loaded reports</> : <>match data<br />unavailable</>}</span>
            </div>
            <div className="fieldnote-rule" />
            <div className="fieldnote-foot">
              <span>PRIVATE BY DESIGN</span>
              <span>NO OWNERSHIP ANSWERS SHOWN</span>
            </div>
          </aside>
          <div className="hero-bottom">
            <span>01 — REPORT</span><span>02 — CHECK THE EVIDENCE</span><span>03 — REUNITE</span>
            <div className="hero-bottom-line" />
          </div>
        </section>

        <section className="pulse-section" id="pulse" aria-labelledby="pulse-title">
          <div className="pulse-heading">
            <div>
              <div className="section-kicker">CAMPUS PULSE / LIVE FROM THE BOARD</div>
              <h2 id="pulse-title">What’s moving<br /><em>around campus.</em></h2>
            </div>
            <p className="pulse-context">
              {loading
                ? 'Loading the latest reports and match signals…'
                : refreshError
                  ? 'Pulse is unavailable until report data can be loaded.'
                  : `A readout of ${reports.length} loaded report${reports.length === 1 ? '' : 's'}${matchesAvailable ? ` and ${matches.length} loaded match suggestion${matches.length === 1 ? '' : 's'}` : ' · match data unavailable'}.`}
            </p>
          </div>
          <div className="pulse-board">
            {loading ? (
              <div className="pulse-status"><span className="loader" /> Gathering campus signals…</div>
            ) : refreshError ? (
              <div className="pulse-status" role="status">No pulse to show while report data is unavailable.</div>
            ) : (
              <>
                <div className="pulse-metrics" aria-label="Loaded recovery totals">
                  <article className="pulse-metric"><span className="metric-index">01 / OPEN</span><strong>{campusPulse.activeReports}</strong><span>active reports loaded</span></article>
                  <article className="pulse-metric"><span className="metric-index">02 / SIGNAL</span><strong>{matchesAvailable ? campusPulse.potentialMatches : '—'}</strong><span>{matchesAvailable ? 'open match suggestions' : 'match data unavailable'}</span></article>
                  <article className="pulse-metric"><span className="metric-index">03 / RETURNED</span><strong>{campusPulse.returnedReports}</strong><span>items marked returned</span></article>
                </div>
                <div className="pulse-signals">
                  <div className="signal-note">
                    <span className="signal-label">MOST REPORTED CATEGORY</span>
                    <strong>{campusPulse.leadingCategory?.[0] || 'No category signal yet'}</strong>
                    <span>{campusPulse.leadingCategory ? `${campusPulse.leadingCategory[1]} loaded report${campusPulse.leadingCategory[1] === 1 ? '' : 's'}` : 'Appears when reports are available'}</span>
                  </div>
                  <div className="signal-note">
                    <span className="signal-label">BUSIEST REPORTED PLACE</span>
                    <strong>{campusPulse.leadingLocation?.[0] || 'No location signal yet'}</strong>
                    <span>{campusPulse.leadingLocation ? `${campusPulse.leadingLocation[1]} loaded report${campusPulse.leadingLocation[1] === 1 ? '' : 's'}` : 'Appears when reports are available'}</span>
                  </div>
                  <div className="cadence-note">
                    <div className="cadence-heading"><span className="signal-label">REPORT CADENCE / 7 DAYS</span><span>{campusPulse.cadence.reduce((total, day) => total + day.count, 0)} total</span></div>
                    <div className="cadence-chart" role="img" aria-label={`Reports created during the last seven days: ${campusPulse.cadence.map((day) => `${day.label} ${day.count}`).join(', ')}`}>
                      {campusPulse.cadence.map((day) => (
                        <div className="cadence-day" key={day.date.toISOString()}>
                          <span className="cadence-bar-wrap" title={`${day.count} report${day.count === 1 ? '' : 's'}`}>
                            <i style={{ height: `${Math.max(4, (day.count / campusPulse.cadencePeak) * 100)}%` }} />
                          </span>
                          <span>{day.label}</span>
                        </div>
                      ))}
                    </div>
                    {campusPulse.cadence.every((day) => day.count === 0) && (
                      <span className="cadence-empty">No reports created in the last seven days.</span>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
          <p className="pulse-footnote">Signals reflect only the currently loaded public reports and match suggestions. No personal ownership details are used.</p>
        </section>

        <section className="reports-section" id="reports">
          <div className="section-heading">
            <div>
              <div className="section-kicker">THE COMMUNITY BOARD</div>
              <h2>Recently reported</h2>
            </div>
            <span className="report-total">{refreshError ? 'Unavailable' : `${reports.length} loaded`}</span>
          </div>
          <div className="toolbar">
            <div className="search-wrap">
              <span aria-hidden="true">⌕</span>
              <input
                type="search"
                placeholder="Search reports, places, or details"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                aria-label="Search reports"
              />
            </div>
            <select
              aria-label="Filter by category"
              value={categoryFilter}
              onChange={(event) => setCategoryFilter(event.target.value)}
            >
              <option value="all">All categories</option>
              {CATEGORIES.map((category) => <option key={category}>{category}</option>)}
            </select>
            <div className="tab-list" role="tablist" aria-label="Report type">
              {[['all', 'Everything'], ['lost', 'Lost'], ['found', 'Found']].map(([value, label]) => (
                <button
                  key={value}
                  role="tab"
                  aria-selected={activeTab === value}
                  className={activeTab === value ? 'tab active' : 'tab'}
                  onClick={() => setActiveTab(value)}
                >{label}</button>
              ))}
            </div>
          </div>

          {refreshError && <div className="inline-alert error" role="alert">{refreshError}</div>}
          {workflowWarning && <div className="inline-alert warning" role="status">{workflowWarning}</div>}
          {imageWarning && <div className="inline-alert warning" role="status">{imageWarning}</div>}

          {loading ? (
            <div className="empty-state"><span className="loader" /> Loading reports…</div>
          ) : filteredReports.length ? (
            <div className="report-grid">
              {filteredReports.map((report) => (
                <article className="report-card" key={report.id}>
                  <div className={`report-image ${report.item_type}`}>
                    {imageUrls[report.id] ? (
                      <img src={imageUrls[report.id]} alt="" loading="lazy" />
                    ) : (
                      <span className="image-placeholder" aria-hidden="true">
                        {report.item_type === 'lost' ? '⌕' : '✳'}
                      </span>
                    )}
                    <span className={`type-pill ${report.item_type}`}>{report.item_type}</span>
                  </div>
                  <div className="report-content">
                    <div className="report-meta">
                      <span>{report.category}</span>
                      <span className="meta-dot" />
                      <span>{formatDate(report.item_date)}</span>
                    </div>
                    <h3>{report.title}</h3>
                    <p className="report-description">{report.description}</p>
                    <div className="location-line"><span>⌖</span>{report.location}</div>
                    <div className="report-card-footer">
                      <span className={`status-pill status-${report.status || 'open'}`}>
                        {statusLabel(report.status || 'open')}
                      </span>
                      {ownedReportIds.includes(report.id) &&
                        !['claimed', 'returned', 'closed'].includes(report.status) && (
                          <button
                            className="text-button"
                            disabled={savingStatus === report.id}
                            onClick={() => closeReport(report)}
                          >
                            {savingStatus === report.id ? 'Saving…' : 'Close report'}
                          </button>
                        )}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          ) : (
            <div className="empty-state">
              <span className="empty-icon">⌕</span>
              <h3>{refreshError ? 'Reports could not be loaded.' : reports.length ? 'No reports match that search.' : 'The board is waiting for its first report.'}</h3>
              <p>{refreshError ? 'Try again later. No empty-board signal is shown while the report service is unavailable.' : reports.length ? 'Try another phrase or change the filters.' : 'Be the first to help something find its way back.'}</p>
              {!reports.length && !refreshError && <button className="button" onClick={() => openReport('lost')}>Create a report</button>}
            </div>
          )}
        </section>

        <section className="matches-section" id="matches">
          <div className="section-heading">
            <div>
              <div className="section-kicker">THE DETECTIVE WORK</div>
              <h2>Match briefs</h2>
            </div>
            <span className="report-total">{matchesAvailable ? `${campusPulse.potentialMatches} open signals` : 'Match data unavailable'}</span>
          </div>
          {matches.length ? (
            <div className="matches-list">
              {matches.map((match) => {
                const lost = reportById[match.lost_item_id]
                const found = reportById[match.found_item_id]
                if (!lost || !found) return null
                return (
                  <article className="match-card" key={match.id}>
                    <div className="match-score">
                      <strong>{match.confidence}%</strong>
                      <span>recorded score</span>
                      <small>Rule-based comparison</small>
                    </div>
                    <div className="match-pair">
                      <div className="match-report">
                        <b>LOST REPORT</b><strong>{lost.title}</strong>
                        <span>{lost.category} · {formatDate(lost.item_date)}</span>
                        <span className="match-location">⌖ {lost.location}</span>
                      </div>
                      <span className="match-arrow" aria-hidden="true">↔</span>
                      <div className="match-report">
                        <b>FOUND REPORT</b><strong>{found.title}</strong>
                        <span>{found.category} · {formatDate(found.item_date)}</span>
                        <span className="match-location">⌖ {found.location}</span>
                      </div>
                      <div className="match-brief-detail">
                        <span className="signal-label">PUBLIC EVIDENCE</span>
                        <div className="evidence-list">
                          {getMatchEvidence(lost, found).length ? (
                            getMatchEvidence(lost, found).map((evidence) => (
                              <span className="evidence-chip" key={evidence}>{evidence}</span>
                            ))
                          ) : (
                            <span className="evidence-chip">Compare the public report details</span>
                          )}
                        </div>
                        <p>{match.reasoning || 'A deterministic comparison found overlapping public report details.'}</p>
                        <span className="safe-next-step">Next: confirm ownership with the private verification question. Never share its answer publicly.</span>
                      </div>
                    </div>
                    <div className="match-action">
                      <span className={`status-pill status-${match.status}`}>
                        {match.status === 'verified' ? 'Ownership verified' : match.status === 'returned' ? 'Returned' : match.status === 'rejected' ? 'Not a match' : 'Verification pending'}
                      </span>
                      {match.status !== 'rejected' && match.status !== 'returned' && (
                        <button className="button button-small" onClick={() => beginVerification(match)}>
                          {match.status === 'verified' ? 'Confirm return' : 'Verify privately'}
                        </button>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          ) : (
            <div className="matches-empty">
              <span>✳</span>
              <p>When reports share meaningful details, potential matches will appear here with an explanation.</p>
            </div>
          )}
        </section>

        <section className="updates-section" id="updates">
          <div className="updates-title">
            <div className="section-kicker">A LITTLE GOOD NEWS</div>
            <h2>Recent updates</h2>
          </div>
          {notifications.length ? (
            <ul className="updates-list">
              {notifications.slice(0, 4).map((notification) => (
                <li key={notification.id}><span className="update-dot" /><span>{notification.message}</span><time>{formatDate(notification.createdAt)}</time></li>
              ))}
            </ul>
          ) : (
            <p className="updates-empty">Match and recovery updates will show up here.</p>
          )}
          <p className="notification-note">Updates are saved in this browser on this device.</p>
        </section>

        <section className="closing-cta">
          <span className="closing-star">✳</span>
          <div><div className="section-kicker">SOMETHING MISSING?</div><h2>Let’s bring it back.</h2></div>
          <button className="button button-light" onClick={() => openReport('lost')}>Start a report <span>↗</span></button>
        </section>
      </main>

      <footer className="footer">
        <a className="brand footer-brand" href="#"><span className="brand-mark">F</span><span>findback<span className="brand-period">.</span></span></a>
        <span>Made for the things that matter.</span>
        <span>FindBack · Campus lost & found</span>
      </footer>

      {modalType && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) closeModal()
        }}>
          <section className="modal" role="dialog" aria-modal="true" aria-labelledby="report-title">
            <button className="modal-close" aria-label="Close form" onClick={closeModal}>×</button>
            <div className="section-kicker">{modalType === 'lost' ? 'HELP US LOOK' : 'HELP SOMEONE FIND IT'}</div>
            <h2 id="report-title">{modalType === 'lost' ? 'Report a lost item' : 'Report a found item'}</h2>
            <p className="modal-intro">Share the useful details publicly, then add a private question only the real owner can answer.</p>
            <form onSubmit={submitReport}>
              <label>
                Item name
                <input required maxLength={100} value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} placeholder="e.g. Blue water bottle" />
              </label>
              <div className="form-row">
                <label>
                  Category
                  <select required value={form.category} onChange={(event) => setForm({ ...form, category: event.target.value })}>
                    <option value="">Choose one</option>
                    {CATEGORIES.map((category) => <option key={category}>{category}</option>)}
                  </select>
                </label>
                <label>
                  {modalType === 'lost' ? 'Date last seen' : 'Date found'}
                  <input required type="date" max={new Date().toISOString().slice(0, 10)} value={form.item_date} onChange={(event) => setForm({ ...form, item_date: event.target.value })} />
                </label>
              </div>
              <label>
                {modalType === 'lost' ? 'Last-seen location' : 'Found location'}
                <input required maxLength={120} value={form.location} onChange={(event) => setForm({ ...form, location: event.target.value })} placeholder="e.g. Library, second floor" />
              </label>
              <label>
                Public description
                <textarea required minLength={10} maxLength={1000} rows={3} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder="Describe visible features without giving away your private verification detail." />
              </label>
              <label className="upload-field">
                Photo <span className="optional-label">Optional · JPG, PNG, WebP · up to 5 MB</span>
                <input type="file" accept="image/jpeg,image/png,image/webp" onChange={onImageChange} />
                {image && <span className="selected-file">{image.name} · {(image.size / 1024 / 1024).toFixed(1)} MB</span>}
              </label>
              <div className="private-fields">
                <div className="private-heading"><span>🔒</span><div><b>Private ownership check</b><small>Never shown on the public listing.</small></div></div>
                <label>
                  Question only the owner can answer
                  <input required minLength={8} maxLength={180} value={form.verification_question} onChange={(event) => setForm({ ...form, verification_question: event.target.value })} placeholder="What is engraved on the back?" />
                </label>
                <label>
                  The answer
                  <input required minLength={2} maxLength={180} value={form.verification_answer} onChange={(event) => setForm({ ...form, verification_answer: event.target.value })} placeholder="Keep this detail private" />
                </label>
              </div>
              {formError && <div className="inline-alert error" role="alert">{formError}</div>}
              {formSuccess && <div className="inline-alert success" role="status">{formSuccess}</div>}
              <button className="button submit-button" type="submit" disabled={submitting}>
                {submitting ? 'Saving your report…' : 'Publish report'} <span>↗</span>
              </button>
            </form>
          </section>
        </div>
      )}

      {verificationMatch && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !verifying) setVerificationMatch(null)
        }}>
          <section className="modal verify-modal" role="dialog" aria-modal="true" aria-labelledby="verify-title">
            <button className="modal-close" aria-label="Close verification" onClick={() => setVerificationMatch(null)}>×</button>
            <div className="section-kicker">PRIVATE OWNERSHIP CHECK</div>
            <h2 id="verify-title">Is this yours?</h2>
            <p className="modal-intro">A match suggestion is not proof of ownership. Answer the private question to verify the item.</p>
            {verificationQuestion ? (
              <form onSubmit={verifyOwnership}>
                <div className="verification-question">{verificationQuestion}</div>
                <label>
                  Your answer
                  <input autoFocus required value={verificationAnswer} onChange={(event) => setVerificationAnswer(event.target.value)} />
                </label>
                {verificationError && <div className="inline-alert error" role="alert">{verificationError}</div>}
                {verificationNotice && <div className="inline-alert success" role="status">{verificationNotice}</div>}
                <button className="button submit-button" disabled={verifying}>
                  {verifying ? 'Checking answer…' : 'Check ownership'}
                </button>
                {verificationNotice && (
                  <button
                    className="button button-outline submit-button"
                    disabled={savingStatus === verificationMatch.id}
                    onClick={() => markReturned(verificationMatch)}
                    type="button"
                  >
                    {savingStatus === verificationMatch.id ? 'Recording return…' : 'Confirm item was returned'}
                  </button>
                )}
              </form>
            ) : verificationError ? (
              <div className="inline-alert error" role="alert">{verificationError}</div>
            ) : <div className="empty-state compact"><span className="loader" /> Loading private question…</div>}
          </section>
        </div>
      )}

      {authModalOpen && !user && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeAuthModal()
          }}
        >
          <section className="modal auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title">
            <button className="modal-close" aria-label="Close sign-in" onClick={closeAuthModal}>×</button>
            <div className="section-kicker">YOUR FINDBACK ACCOUNT</div>
            <h2 id="auth-title">Sign in with email</h2>
            <p className="modal-intro">
              No password needed. We’ll email you a secure link to verify your address and sign in.
            </p>
            <form onSubmit={sendSignInLink}>
              <label>
                Email address
                <input
                  type="email"
                  autoComplete="email"
                  maxLength={254}
                  required
                  value={authEmail}
                  onChange={(event) => setAuthEmail(event.target.value)}
                  placeholder="you@example.com"
                />
              </label>
              {authError && <div className="inline-alert error" role="alert">{authError}</div>}
              {authMessage && <div className="inline-alert success" role="status">{authMessage}</div>}
              <button className="button submit-button" type="submit" disabled={authBusy}>
                {authBusy ? 'Sending link…' : 'Email me a sign-in link'}
              </button>
            </form>
          </section>
        </div>
      )}
    </div>
  )
}

export default App
