import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, ApiError, type Friend, type Performance, type Signup, type Stage } from '../api/client'
import { AlertIcon, CheckIcon, StageIcon, StarIcon, WalkIcon } from '../components/icons'
import { Empty, ErrorNote, IconSwap, Screen, Segmented, Sheet, Skeleton, Toast } from '../components/ui'
import { useI18n } from '../i18n'
import { dayPlan, groupByDay, isLive } from '../lib/calendar'
import { festivalDay, formatDay, formatTime } from '../lib/format'
import { festivalKey } from '../lib/offlineStore'
import { useAsync, useOfflineAsync } from '../lib/useAsync'
import { useRealtime, useSession } from '../state/session'

type View = 'all' | 'mine' | 'friends'

/** Huidige tijd, elke 30 seconden bijgewerkt (voor "nu live"). */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

/** Wat er nu speelt en wat zo meteen begint, per podium (alleen vandaag). */
function NowAndNext({
  stages,
  performances,
  stageIndex,
  onOpen,
}: {
  stages: Stage[]
  performances: Performance[]
  stageIndex: (id: string) => number
  onOpen: (p: Performance) => void
}) {
  const { t, locale } = useI18n()
  const now = useNow()
  const today = festivalDay(new Date(now).toISOString())
  const posters = stages
    .map((stage) => {
      const sets = performances.filter((p) => p.stageId === stage.id && p.status !== 'geannuleerd')
      const live = sets.find((p) => isLive(p, now))
      const next = sets.find((p) => Date.parse(p.startsAt) > now && festivalDay(p.startsAt) === today)
      const p = live ?? next
      return p ? { p, stage, live: Boolean(live) } : null
    })
    .filter((x) => x !== null)
    .sort((a, b) => Number(b.live) - Number(a.live) || a.p.startsAt.localeCompare(b.p.startsAt))
  if (posters.length === 0) return null

  return (
    <section className="now-next" aria-labelledby="now-next-title">
      <h2 id="now-next-title">{t('timetable.onStages')}</h2>
      <div className="now-next-track">
        {posters.map(({ p, stage, live }) => {
          const minutesLeft = Math.max(1, Math.round((Date.parse(p.endsAt) - now) / 60_000))
          return (
            <button key={p.id} type="button" className={`poster ${live ? 'is-live' : ''}`} onClick={() => onOpen(p)}>
              <StageIcon index={stageIndex(stage.id)} className="poster-art" />
              <span className="poster-badge">
                {live ? t('timetable.liveFor', { minutes: minutesLeft }) : t('timetable.startsAt', { time: formatTime(p.startsAt, locale) })}
              </span>
              <span className="poster-artist">{p.artist}</span>
              <span className="poster-meta">
                {stage.name}, {formatTime(p.startsAt, locale)}–{formatTime(p.endsAt, locale)}
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

/** Eén optreden in de lijst: de hele regel opent het optreden, de ster bewaart het. */
function SetRow({
  p,
  stage,
  stageIndex,
  live,
  saved,
  going,
  popped,
  onOpen,
  onToggleSaved,
}: {
  p: Performance
  stage: string
  stageIndex: number
  live: boolean
  saved: boolean
  going: boolean
  popped: boolean
  onOpen: () => void
  onToggleSaved: () => void
}) {
  const { t, locale } = useI18n()
  return (
    <li className={`set status-${p.status} ${live ? 'is-live' : ''} ${going ? 'is-going' : ''}`}>
      <button type="button" className="set-open" onClick={onOpen}>
        <time className="set-time" dateTime={p.startsAt}>
          {formatTime(p.startsAt, locale)}
          <span>{formatTime(p.endsAt, locale)}</span>
        </time>
        <span className="set-main">
          <span className="set-artist">{p.artist}</span>
          <span className="set-meta">
            <span className="set-stage">
              <StageIcon index={stageIndex} width={16} height={16} />
              {stage}
            </span>
            {/* "Nu live" zie je aan het violette tijdsvak; de tekst is er voor schermlezers */}
            {live && <span className="visually-hidden">{t('timetable.liveNow')}</span>}
            {p.status !== 'gepland' && <span className={`badge ${p.status}`}>{t(`status.${p.status}`)}</span>}
            {going && <span className="badge going">{t('timetable.signedUp')}</span>}
          </span>
        </span>
      </button>
      <button
        type="button"
        className={`star ${saved ? 'on' : ''} ${popped ? 'pop' : ''}`}
        aria-pressed={saved}
        aria-label={t(saved ? 'timetable.remove' : 'timetable.add', { artist: p.artist })}
        onClick={onToggleSaved}
      >
        <IconSwap on={saved} onIcon={<StarIcon filled />} offIcon={<StarIcon />} />
      </button>
    </li>
  )
}

/** Alles over één optreden, met bewaren en aanmelden ("Ik ga"). */
function PerformanceSheet({
  p,
  stage,
  stageIndex,
  live,
  saved,
  going,
  busy,
  onClose,
  onToggleSaved,
  onToggleGoing,
}: {
  p: Performance | null
  stage: string
  stageIndex: number
  live: boolean
  saved: boolean
  going: boolean
  busy: boolean
  onClose: () => void
  onToggleSaved: () => void
  onToggleGoing: () => void
}) {
  const { t, locale } = useI18n()
  const cancelled = p?.status === 'geannuleerd'
  return (
    <Sheet open={p !== null} onClose={onClose} title={p?.artist ?? ''}>
      {p && (
        <div className="perf">
          <div className="perf-hero">
            <StageIcon index={stageIndex} className="perf-art" />
            {live && <span className="badge live">{t('timetable.liveNow')}</span>}
            {p.status !== 'gepland' && <span className={`badge ${p.status}`}>{t(`status.${p.status}`)}</span>}
            <p className="perf-when">
              {formatDay(festivalDay(p.startsAt), locale)}, {formatTime(p.startsAt, locale)}–{formatTime(p.endsAt, locale)}
            </p>
            <p className="perf-where">
              <StageIcon index={stageIndex} width={18} height={18} />
              {stage}
            </p>
          </div>
          {p.description && <p className="perf-description">{p.description}</p>}
          {p.signupCapacity ? <p className="muted small">{t('timetable.limited', { count: p.signupCapacity })}</p> : null}

          {going && (
            <p className="perf-going" role="status">
              <CheckIcon width={20} height={20} />
              {t('timetable.goingNote')}
            </p>
          )}

          <div className="perf-actions">
            {!cancelled && (
              <button type="button" className={`button block ${going ? 'outline' : 'primary'}`} disabled={busy} onClick={onToggleGoing}>
                {going ? t('timetable.cancelSignup') : t('timetable.signup')}
              </button>
            )}
            <button type="button" className="button block" aria-pressed={saved} onClick={onToggleSaved}>
              <StarIcon filled={saved} width={20} height={20} />
              {saved ? t('timetable.saved') : t('timetable.save')}
            </button>
          </div>
        </div>
      )}
    </Sheet>
  )
}

export function CalendarScreen({ initialFriend }: { initialFriend?: string | null }) {
  const { t, locale } = useI18n()
  const now = useNow()
  const [view, setView] = useState<View>(initialFriend ? 'friends' : 'all')
  const [stageFilter, setStageFilter] = useState<string>('all')
  const [day, setDay] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [friendId, setFriendId] = useState<string | null>(initialFriend ?? null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // Act die net een ster kreeg: die krijgt een korte puls
  const [popped, setPopped] = useState<string | null>(null)

  // Podia, optredens en je eigen kalender ook op de telefoon bewaren: zonder bereik zie je dan de
  // laatst opgehaalde kalender. App.tsx bouwt dit scherm opnieuw op bij een ander festival.
  const { me } = useSession()
  const key = (name: string) => festivalKey(me?.festivalId ?? null, name)
  const stages = useOfflineAsync(key('stages'), () => api.get<Stage[]>('/stages'))
  const performances = useOfflineAsync(key('performances'), () => api.get<Performance[]>('/performances'))
  const mine = useOfflineAsync(key('my-timetable'), () => api.get<Performance[]>('/me/timetable'))
  const signups = useAsync(() => api.get<Signup[]>('/me/signups'))
  const friends = useOfflineAsync('friends', () => api.get<Friend[]>('/friends'))
  const friendTimetable = useAsync(async () => {
    if (!friendId) return null
    try {
      return await api.get<Performance[]>(`/friends/${friendId}/timetable`)
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return 'not-shared' as const
      throw e
    }
  }, [friendId])

  // Live updates vanuit het beheerportal
  const setPerformances = performances.setData
  const setMine = mine.setData
  useRealtime<Performance>(
    'timetable.update',
    useCallback(
      (updated) => {
        const merge = (list: Performance[] | undefined) =>
          list?.some((p) => p.id === updated.id) ? list.map((p) => (p.id === updated.id ? updated : p)) : list
        setPerformances((list) => (list?.some((p) => p.id === updated.id) ? merge(list) : [...(list ?? []), updated]))
        setMine(merge)
      },
      [setPerformances, setMine],
    ),
  )

  const mineIds = useMemo(() => new Set(mine.data?.map((p) => p.id)), [mine.data])
  const signedUp = useMemo(() => new Set(signups.data?.map((s) => s.performanceId)), [signups.data])
  const stageName = (id: string) => stages.data?.find((s) => s.id === id)?.name ?? ''
  const stageIndex = (id: string) => Math.max(stages.data?.findIndex((s) => s.id === id) ?? 0, 0)

  const source: Performance[] =
    view === 'all' ? (performances.data ?? []) : view === 'mine' ? (mine.data ?? []) : Array.isArray(friendTimetable.data) ? friendTimetable.data : []
  // In "Mijn dag" zie je altijd alles wat je bewaard hebt, ook als er een podium gekozen was
  const filtered = view === 'mine' ? source : source.filter((p) => stageFilter === 'all' || p.stageId === stageFilter)
  const byDay = groupByDay(filtered)
  const allDays = [...groupByDay(performances.data ?? []).keys()]
  const today = festivalDay(new Date(now).toISOString())
  const activeDay = day && allDays.includes(day) ? day : allDays.includes(today) ? today : (allDays[0] ?? null)
  const items = activeDay ? (byDay.get(activeDay) ?? []) : []
  const open = performances.data?.find((p) => p.id === openId) ?? mine.data?.find((p) => p.id === openId) ?? null

  // Optimistic update: de ster gaat meteen aan of uit. Lukt het niet, dan zetten we hem terug en melden we dat.
  async function toggleSaved(p: Performance) {
    const failed = () => {
      setToast(t('common.error'))
      void mine.reload()
    }
    if (mineIds.has(p.id)) {
      setMine((list) => list?.filter((x) => x.id !== p.id))
      await api.delete(`/me/timetable/${p.id}`).catch(failed)
    } else {
      setPopped(p.id)
      setMine((list) => [...(list ?? []), p])
      await api.put(`/me/timetable/${p.id}`).catch(failed)
    }
  }

  // "Ik ga": aanmelden kan bij elk optreden. Wie gaat, krijgt het optreden ook in zijn kalender.
  async function toggleGoing(p: Performance) {
    setBusy(true)
    try {
      if (signedUp.has(p.id)) {
        await api.delete(`/performances/${p.id}/signup`)
      } else {
        await api.post(`/performances/${p.id}/signup`)
        if (!mineIds.has(p.id)) await toggleSaved(p)
      }
      await signups.reload()
    } catch (e) {
      setToast(e instanceof ApiError && e.status === 409 ? t('timetable.full') : t('common.error'))
    } finally {
      setBusy(false)
    }
  }

  const friendName = friends.data?.find((f) => f.id === friendId)?.displayName ?? ''
  const row = (p: Performance) => (
    <SetRow
      key={p.id}
      p={p}
      stage={stageName(p.stageId)}
      stageIndex={stageIndex(p.stageId)}
      live={isLive(p, now)}
      saved={mineIds.has(p.id)}
      going={signedUp.has(p.id)}
      popped={popped === p.id}
      onOpen={() => setOpenId(p.id)}
      onToggleSaved={() => void toggleSaved(p)}
    />
  )

  return (
    <Screen title={t('tab.timetable')}>
      <div className="days" role="tablist" aria-label={t('timetable.days')}>
        {allDays.map((d) => {
          const [weekday, date] = formatDay(d, locale).split(/\s(.+)/)
          return (
            <button key={d} type="button" role="tab" aria-selected={activeDay === d} className="day" onClick={() => setDay(d)}>
              <span className="day-name">{d === today ? t('timetable.today') : weekday}</span>
              <span className="day-date">{date}</span>
            </button>
          )
        })}
      </div>

      {view === 'all' && stages.data && performances.data && (
        <NowAndNext stages={stages.data} performances={performances.data} stageIndex={stageIndex} onOpen={(p) => setOpenId(p.id)} />
      )}

      <Segmented
        label={t('tab.timetable')}
        value={view}
        onChange={setView}
        options={[
          { value: 'all', label: t('timetable.all') },
          { value: 'mine', label: t('timetable.mine') },
          { value: 'friends', label: t('timetable.friends') },
        ]}
      />

      {view === 'friends' && (
        <label className="select-label">
          {t('timetable.pickFriend')}
          <select value={friendId ?? ''} onChange={(e) => setFriendId(e.target.value || null)}>
            <option value="">—</option>
            {friends.data?.map((f) => (
              <option key={f.id} value={f.id}>
                {f.displayName}
              </option>
            ))}
          </select>
        </label>
      )}

      {view !== 'mine' && (
        <div className="chips scroll" aria-label={t('timetable.allStages')}>
          <button type="button" className={`chip ${stageFilter === 'all' ? 'active' : ''}`} onClick={() => setStageFilter('all')}>
            {t('timetable.allStages')}
          </button>
          {stages.data?.map((s, index) => (
            <button key={s.id} type="button" className={`chip ${stageFilter === s.id ? 'active' : ''}`} onClick={() => setStageFilter(s.id)}>
              <StageIcon index={index} width={18} height={18} />
              {s.name}
            </button>
          ))}
        </div>
      )}

      {performances.error ? <ErrorNote>{t('common.error')}</ErrorNote> : null}
      {view === 'all' && performances.loading && <Skeleton variant="set" rows={4} />}
      {view === 'mine' && mine.loading && <Skeleton variant="set" rows={2} />}
      {view === 'mine' && !mine.loading && items.length === 0 && (
        <Empty
          icon={<StarIcon />}
          action={
            <button type="button" className="button small" onClick={() => setView('all')}>
              {t('timetable.browseAll')}
            </button>
          }
        >
          {t('timetable.empty')}
        </Empty>
      )}
      {view === 'friends' && friendId && friendTimetable.data === 'not-shared' && <Empty>{t('timetable.notShared', { name: friendName })}</Empty>}
      {view === 'friends' && friendId && Array.isArray(friendTimetable.data) && friendTimetable.data.length === 0 && (
        <Empty>{t('timetable.friendEmpty', { name: friendName })}</Empty>
      )}

      {view === 'mine' ? (
        <ol className="lineup my-day">
          {dayPlan(items).map((item, i) =>
            item.kind === 'act' ? (
              row(item.performance)
            ) : item.kind === 'free' ? (
              <li key={`vrij-${i}`} className="day-gap">
                <WalkIcon width={18} height={18} />
                {t('timetable.free', { minutes: item.minutes })}
              </li>
            ) : (
              <li key={`overlap-${item.first.id}-${item.second.id}`} className="day-clash" role="note">
                <AlertIcon width={20} height={20} />
                {t('timetable.clash', { first: item.first.artist, second: item.second.artist })}
              </li>
            ),
          )}
        </ol>
      ) : (
        <ol className="lineup stagger">{items.map(row)}</ol>
      )}

      <PerformanceSheet
        p={open}
        stage={open ? stageName(open.stageId) : ''}
        stageIndex={open ? stageIndex(open.stageId) : 0}
        live={open ? isLive(open, now) : false}
        saved={open ? mineIds.has(open.id) : false}
        going={open ? signedUp.has(open.id) : false}
        busy={busy}
        onClose={() => setOpenId(null)}
        onToggleSaved={() => open && void toggleSaved(open)}
        onToggleGoing={() => open && void toggleGoing(open)}
      />
      <Toast message={toast} onDone={() => setToast(null)} />
    </Screen>
  )
}
