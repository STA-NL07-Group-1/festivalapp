// Integratietests: echte HTTP-verzoeken tegen de echte backend en een echte PostgreSQL.
// Nodig: TEST_DATABASE_URL (een LEGE database; hij wordt bij elke run leeggemaakt).
//   TEST_DATABASE_URL=postgres://festivalapp:festivalapp@localhost:5432/festivalapp_test npm test -w backend
import { createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { WebSocket } from 'ws'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createHttpServer } from '../src/app.ts'
import { loadConfig } from '../src/config.ts'
import { createPool } from '../src/db.ts'
import { mediaType, stripJpegMetadata } from '../src/routes/photos.ts'
import { resolveSocket } from '../src/festival.ts'
import type { Mail } from '../src/mail.ts'
import { createPush, pushSubscriptionsFor, type Push, type PushKind, type PushMessage } from '../src/push.ts'
import { attachRealtime } from '../src/realtime.ts'
import { sha256 } from '../src/security.ts'
import type { Translator } from '../src/translate.ts'
import { REMINDER_MINUTES, sendShowReminders } from '../src/reminders.ts'
import { migrate } from '../scripts/migrate.ts'
import { DEMO_PASSWORD, FIRST_FESTIVAL, SECOND_FESTIVAL, seed } from '../scripts/seed.ts'

const databaseUrl = process.env.TEST_DATABASE_URL
const IOT_KEY = 'sensor-geheim-voor-tests'

let base = ''
let close: () => Promise<void> = async () => {}
// Mails gaan in tests niet naar Resend, maar naar deze lijst
const mailbox: Mail[] = []
// Alle pushmeldingen die de backend probeert te versturen (er zijn geen echte VAPID-sleutels in tests)
const pushes: { userIds: string[]; message: PushMessage; kind?: PushKind }[] = []
let testDb: ReturnType<typeof createPool>
let testPush: Push

/**
 * Nep-vertaler: geen LibreTranslate nodig in tests. Herkent Engels aan een paar woorden, anders de taal van
 * het account, en "vertaalt" door de andere taal ervoor te zetten (EN: … / NL: …).
 */
const fakeTranslator: Translator = {
  enabled: true,
  async translate(texts, fallback) {
    const source = /\b(the|please|is|no)\b/i.test(texts.join(' ')) ? 'en' : fallback
    const translated = texts.map((t) => (t ? `${source === 'nl' ? 'EN' : 'NL'}: ${t}` : t))
    return source === 'nl'
      ? { nl: texts, en: translated, source, failed: false }
      : { nl: translated, en: texts, source, failed: false }
  },
}

/** De token uit de link in de laatste mail aan dit adres (?verify= of ?reset=) */
function linkToken(to: string, param: 'verify' | 'reset'): string {
  const mail = [...mailbox].reverse().find((m) => m.to === to && m.text.includes(`?${param}=`))
  expect(mail, `geen ${param}-mail aan ${to}`).toBeDefined()
  const url = mail!.text.match(/https?:\/\/\S+/)![0]
  return new URL(url).searchParams.get(param)!
}

async function resetDatabase(url: string) {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
  await client.end()
  await migrate(url, () => {})
  await seed(url, () => {})
}

beforeAll(async () => {
  if (!databaseUrl) return
  process.env.TRUST_PROXY = '1'
  await resetDatabase(databaseUrl)
  const config = loadConfig({
    env: 'test',
    databaseUrl,
    corsOrigins: ['http://localhost:5173'],
    iotDeviceKeys: new Map([[createHash('sha256').update(IOT_KEY).digest('hex'), 'test-sensor']]),
  })
  const db = createPool(databaseUrl)
  const mailer = { enabled: true, send: async (mail: Mail) => void mailbox.push(mail) }
  testDb = db
  testPush = {
    ...createPush(db, null),
    async toUsers(userIds, message, kind) {
      pushes.push({ userIds, message, kind })
    },
  }
  const { handler, deps } = createApp({ db, config, push: testPush, mailer, translator: fakeTranslator })
  const server = createHttpServer(handler)
  deps.realtime = attachRealtime(server, {
    corsOrigins: config.corsOrigins,
    redeemTicket: deps.wsTickets.redeem,
    resolve: (userId, festivalId) => resolveSocket(db, userId, festivalId),
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  close = async () => {
    deps.realtime.close()
    await new Promise((resolve) => server.close(resolve))
    await db.end()
  }
})

afterAll(async () => {
  await close()
})

interface Res<T = any> {
  status: number
  body: T
  headers: Headers
}

async function api<T = any>(
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string>; festival?: string } = {},
): Promise<Res<T>> {
  // Elk verzoek een eigen "IP", zodat de rate limits per IP de andere tests niet raken
  const headers: Record<string, string> = { 'X-Forwarded-For': `10.0.${Math.floor(Math.random() * 255)}.${Math.floor(Math.random() * 255)}`, ...options.headers }
  if (options.token) headers.Authorization = `Bearer ${options.token}`
  if (options.festival) headers['X-Festival-Id'] = options.festival
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(base + path, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : undefined, headers: res.headers }
}

const login = async (email: string, password = DEMO_PASSWORD) => {
  const res = await api('POST', '/auth/login', { body: { email, password } })
  expect(res.status).toBe(200)
  return res.body as { accessToken: string; refreshToken: string }
}

/** Id van het account achter een token */
const idOf = async (token: string) => (await api('GET', '/me', { token })).body.id as string

// De seed maakt DEMO-0001 t/m DEMO-0050, maar 0049 en 0050 zijn al van Anna en Bram. Hebben de tests
// meer accounts nodig, dan maakt register() er zelf een ticket bij (TEST-0049, TEST-0050, …).
const SEED_TICKETS = 48
let ticketCounter = 1
async function register(name: string) {
  const number = ticketCounter++
  let ticketCode = `DEMO-${String(number).padStart(4, '0')}`
  if (number > SEED_TICKETS) {
    ticketCode = `TEST-${String(number).padStart(4, '0')}`
    await testDb.query(
      `INSERT INTO tickets (festival_id, code_hash, valid_from, valid_until) VALUES ($1, $2, now() - interval '1 day', now() + interval '30 days')`,
      [FIRST_FESTIVAL, sha256(ticketCode)],
    )
  }
  const res = await api('POST', '/auth/register', {
    body: { ticketCode, email: `${name.toLowerCase()}@test.nl`, password: 'een-heel-sterk-wachtwoord', displayName: name },
  })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  const me = await api('GET', '/me', { token: res.body.accessToken })
  return { ...res.body, id: me.body.id as string, ticketCode }
}

/** WebSocket-adres met een vers eenmalig ticket (het access-token zelf gaat niet in de URL) */
async function wsUrl(token: string, festival?: string) {
  const res = await api('POST', '/realtime/ticket', { token })
  expect(res.status).toBe(201)
  return `${base.replace('http', 'ws')}/ws?ticket=${res.body.ticket}${festival ? `&festival=${festival}` : ''}`
}

async function befriend(a: { accessToken: string }, b: { accessToken: string }) {
  const code = await api('POST', '/friend-codes', { token: a.accessToken })
  expect(code.status).toBe(201)
  const added = await api('POST', '/friends', { token: b.accessToken, body: { code: code.body.code } })
  expect(added.status).toBe(201)
}

describe.skipIf(!databaseUrl)('backend', () => {
  describe('systeem', () => {
    it('health-check werkt zonder login', async () => {
      const res = await api('GET', '/health')
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ status: 'ok' })
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    })

    it('onbekende routes geven 404, verkeerde methode 405', async () => {
      expect((await api('GET', '/bestaat-niet')).status).toBe(404)
      expect((await api('DELETE', '/health')).status).toBe(405)
    })

    it('CORS alleen voor toegestane origins', async () => {
      const ok = await api('GET', '/health', { headers: { Origin: 'http://localhost:5173' } })
      expect(ok.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
      const evil = await api('GET', '/health', { headers: { Origin: 'https://evil.example' } })
      expect(evil.headers.get('access-control-allow-origin')).toBeNull()
    })
  })

  describe('accounts', () => {
    it('registreren met een geldig ticket', async () => {
      const user = await register('Charlie')
      const me = await api('GET', '/me', { token: user.accessToken })
      expect(me.body).toMatchObject({ displayName: 'Charlie', role: 'bezoeker', platformRole: null, festivalId: FIRST_FESTIVAL, shareLocation: false, shareTimetable: false })
      expect(me.body).not.toHaveProperty('passwordHash')
    })

    it('een ticket werkt maar één keer, en een onbekend ticket niet', async () => {
      const first = await register('Dirk')
      const again = await api('POST', '/auth/register', {
        body: { ticketCode: first.ticketCode, email: 'ander@test.nl', password: 'een-heel-sterk-wachtwoord', displayName: 'X' },
      })
      expect(again.status).toBe(409)
      const unknown = await api('POST', '/auth/register', {
        body: { ticketCode: 'NEP-12345678', email: 'nep@test.nl', password: 'een-heel-sterk-wachtwoord', displayName: 'X' },
      })
      expect(unknown.status).toBe(409)
    })

    it('weigert korte en zwakke wachtwoorden', async () => {
      const short = await api('POST', '/auth/register', {
        body: { ticketCode: 'DEMO-0040', email: 'kort@test.nl', password: 'kort', displayName: 'X' },
      })
      expect(short.status).toBe(400)
      const weak = await api('POST', '/auth/register', {
        body: { ticketCode: 'DEMO-0040', email: 'zwak@test.nl', password: 'wachtwoord123', displayName: 'X' },
      })
      expect(weak.status).toBe(400)
    })

    it('verkeerd wachtwoord geeft dezelfde melding als onbekend e-mailadres', async () => {
      const wrong = await api('POST', '/auth/login', { body: { email: 'anna@festival.test', password: 'fout-fout-fout' } })
      const unknown = await api('POST', '/auth/login', { body: { email: 'niemand@festival.test', password: 'fout-fout-fout' } })
      expect(wrong.status).toBe(401)
      expect(unknown.status).toBe(401)
      expect(wrong.body.message).toBe(unknown.body.message)
    })

    it('refresh-token roteert, en hergebruik trekt alle sessies in', async () => {
      const tokens = await login('bram@festival.test')
      const first = await api('POST', '/auth/refresh', { body: { refreshToken: tokens.refreshToken } })
      expect(first.status).toBe(200)
      const reuse = await api('POST', '/auth/refresh', { body: { refreshToken: tokens.refreshToken } })
      expect(reuse.status).toBe(401)
      // Ook het nieuwe token is nu ingetrokken
      const after = await api('POST', '/auth/refresh', { body: { refreshToken: first.body.refreshToken } })
      expect(after.status).toBe(401)
    })

    it('zonder of met een vals token: 401', async () => {
      expect((await api('GET', '/me')).status).toBe(401)
      expect((await api('GET', '/me', { token: 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.' })).status).toBe(401) // gitleaks:allow (bewust ongeldig token)
    })

    it('je kunt je eigen rol niet wijzigen (mass assignment)', async () => {
      const user = await register('Eva')
      const res = await api('PATCH', '/me', { token: user.accessToken, body: { role: 'beheerder' } })
      expect(res.status).toBe(400)
    })

    it('instellingen wijzigen', async () => {
      const user = await register('Fleur')
      const res = await api('PATCH', '/me', { token: user.accessToken, body: { theme: 'donker', locale: 'en' } })
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ theme: 'donker', locale: 'en' })
    })

    it('account verwijderen geeft het ticket vrij', async () => {
      const user = await register('Gijs')
      expect((await api('DELETE', '/me', { token: user.accessToken })).status).toBe(204)
      const again = await api('POST', '/auth/register', {
        body: { ticketCode: user.ticketCode, email: 'gijs2@test.nl', password: 'een-heel-sterk-wachtwoord', displayName: 'Gijs' },
      })
      expect(again.status).toBe(201)
    })
  })

  describe('mail en wachtwoord', () => {
    it('registreren stuurt een welkomstmail; de link bevestigt het e-mailadres maar één keer', async () => {
      const user = await register('Hidde')
      expect((await api('GET', '/me', { token: user.accessToken })).body.emailVerified).toBe(false)
      const welcome = mailbox.findLast((m) => m.to === 'hidde@test.nl')
      expect(welcome?.subject).toBe('Welkom bij Festival Buddy')
      expect(welcome?.html).toContain('Welkom, Hidde!')

      const token = linkToken('hidde@test.nl', 'verify')
      expect((await api('POST', '/auth/verify-email', { body: { token } })).status).toBe(204)
      expect((await api('GET', '/me', { token: user.accessToken })).body.emailVerified).toBe(true)
      expect((await api('POST', '/auth/verify-email', { body: { token } })).status).toBe(400)
    })

    it('opnieuw sturen maakt de oude link ongeldig, en stuurt niets als het adres al bevestigd is', async () => {
      const user = await register('Ilona')
      const old = linkToken('ilona@test.nl', 'verify')
      expect((await api('POST', '/me/verify-email', { token: user.accessToken })).status).toBe(204)
      const fresh = linkToken('ilona@test.nl', 'verify')
      expect(fresh).not.toBe(old)
      expect((await api('POST', '/auth/verify-email', { body: { token: old } })).status).toBe(400)
      expect((await api('POST', '/auth/verify-email', { body: { token: fresh } })).status).toBe(204)

      const before = mailbox.length
      expect((await api('POST', '/me/verify-email', { token: user.accessToken })).status).toBe(204)
      expect(mailbox.length).toBe(before)
    })

    it('wachtwoord vergeten: zelfde antwoord voor een onbekend adres, en daar gaat geen mail heen', async () => {
      const before = mailbox.length
      const res = await api('POST', '/auth/forgot-password', { body: { email: 'niemand@test.nl' } })
      expect(res.status).toBe(204)
      expect(mailbox.length).toBe(before)
    })

    it('wachtwoord herstellen met de link: oude sessies vervallen en de link werkt maar één keer', async () => {
      const user = await register('Jules')
      expect((await api('POST', '/auth/forgot-password', { body: { email: 'jules@test.nl' } })).status).toBe(204)
      const token = linkToken('jules@test.nl', 'reset')

      // Te zwak: geweigerd, maar de link blijft bruikbaar
      const weak = await api('POST', '/auth/reset-password', { body: { token, password: 'wachtwoord123' } })
      expect(weak.status).toBe(400)

      const ok = await api('POST', '/auth/reset-password', { body: { token, password: 'nieuw-en-heel-sterk-wachtwoord' } })
      expect(ok.status).toBe(204)
      expect(mailbox.findLast((m) => m.to === 'jules@test.nl')?.subject).toBe('Je wachtwoord is gewijzigd')
      expect((await api('POST', '/auth/refresh', { body: { refreshToken: user.refreshToken } })).status).toBe(401)
      expect((await api('POST', '/auth/login', { body: { email: 'jules@test.nl', password: 'een-heel-sterk-wachtwoord' } })).status).toBe(401)
      await login('jules@test.nl', 'nieuw-en-heel-sterk-wachtwoord')
      // De link bewijst ook dat het e-mailadres van jou is
      const me = await api('GET', '/me', { token: (await login('jules@test.nl', 'nieuw-en-heel-sterk-wachtwoord')).accessToken })
      expect(me.body.emailVerified).toBe(true)

      const again = await api('POST', '/auth/reset-password', { body: { token, password: 'nog-een-ander-sterk-wachtwoord' } })
      expect(again.status).toBe(400)
    })

    it('ingelogd wachtwoord wijzigen: fout huidig wachtwoord geeft 400 (geen uitlog), daarna nieuwe tokens', async () => {
      const user = await register('Koen')
      const wrong = await api('PUT', '/me/password', {
        token: user.accessToken,
        body: { currentPassword: 'niet-mijn-wachtwoord', newPassword: 'nieuw-en-heel-sterk-wachtwoord' },
      })
      expect(wrong.status).toBe(400)

      const res = await api('PUT', '/me/password', {
        token: user.accessToken,
        body: { currentPassword: 'een-heel-sterk-wachtwoord', newPassword: 'nieuw-en-heel-sterk-wachtwoord' },
      })
      expect(res.status).toBe(200)
      expect(res.body.refreshToken).toBeTruthy()
      // Andere sessies zijn ingetrokken, de nieuwe werkt
      expect((await api('POST', '/auth/refresh', { body: { refreshToken: user.refreshToken } })).status).toBe(401)
      expect((await api('POST', '/auth/refresh', { body: { refreshToken: res.body.refreshToken } })).status).toBe(200)
      await login('koen@test.nl', 'nieuw-en-heel-sterk-wachtwoord')
      expect(mailbox.findLast((m) => m.to === 'koen@test.nl')?.subject).toBe('Je wachtwoord is gewijzigd')
    })
  })

  describe('vrienden en locatie', () => {
    it('vriendcode werkt één keer en niet voor jezelf', async () => {
      const a = await register('Hanna')
      const b = await register('Ivo')
      const c = await register('Jan')
      const code = await api('POST', '/friend-codes', { token: a.accessToken })
      expect(code.body.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
      expect(code.body.qrPayload).toContain(code.body.code)

      expect((await api('POST', '/friends', { token: a.accessToken, body: { code: code.body.code } })).status).toBe(404)
      expect((await api('POST', '/friends', { token: b.accessToken, body: { code: code.body.code.toLowerCase() } })).status).toBe(201)
      expect((await api('POST', '/friends', { token: c.accessToken, body: { code: code.body.code } })).status).toBe(404)

      const friends = await api('GET', '/friends', { token: a.accessToken })
      expect(friends.body.map((f: { displayName: string }) => f.displayName)).toEqual(['Ivo'])
    })

    it('locatie alleen zichtbaar voor vrienden, en alleen als delen aan staat', async () => {
      const a = await register('Kim')
      const friend = await register('Lars')
      const stranger = await register('Mo')
      await befriend(a, friend)

      const denied = await api('PUT', '/me/location', { token: a.accessToken, body: { latitude: 52.38, longitude: 4.87 } })
      expect(denied.status).toBe(403)

      await api('PATCH', '/me', { token: a.accessToken, body: { shareLocation: true } })
      expect((await api('PUT', '/me/location', { token: a.accessToken, body: { latitude: 52.38, longitude: 4.87 } })).status).toBe(204)

      const seen = await api('GET', '/friends/locations', { token: friend.accessToken })
      expect(seen.body).toHaveLength(1)
      expect(seen.body[0]).toMatchObject({ userId: a.id, displayName: 'Kim', latitude: 52.38 })
      expect((await api('GET', '/friends/locations', { token: stranger.accessToken })).body).toEqual([])

      // Delen uitzetten wist de locatie meteen
      await api('PATCH', '/me', { token: a.accessToken, body: { shareLocation: false } })
      expect((await api('GET', '/friends/locations', { token: friend.accessToken })).body).toEqual([])
    })

    it('coördinaten buiten bereik worden geweigerd', async () => {
      const a = await register('Noor')
      await api('PATCH', '/me', { token: a.accessToken, body: { shareLocation: true } })
      expect((await api('PUT', '/me/location', { token: a.accessToken, body: { latitude: 120, longitude: 4 } })).status).toBe(400)
    })

    it('vriend verwijderen stopt alles', async () => {
      const a = await register('Olaf')
      const b = await register('Pien')
      await befriend(a, b)
      expect((await api('DELETE', `/friends/${b.id}`, { token: a.accessToken })).status).toBe(204)
      expect((await api('GET', `/messages/${b.id}`, { token: a.accessToken })).status).toBe(404)
    })
  })

  describe('pins en chat', () => {
    it('pins van vrienden zichtbaar, privé-pins niet', async () => {
      const a = await register('Quinn')
      const b = await register('Rosa')
      await befriend(a, b)
      await api('POST', '/pins', { token: a.accessToken, body: { label: 'Tent', latitude: 52.38, longitude: 4.87 } })
      await api('POST', '/pins', { token: a.accessToken, body: { label: 'Geheim', latitude: 52.38, longitude: 4.87, visibility: 'prive' } })
      const pins = await api('GET', '/pins', { token: b.accessToken })
      expect(pins.body.map((p: { label: string }) => p.label)).toEqual(['Tent'])
      // Andermans pin verwijderen kan niet
      const own = (await api('GET', '/pins', { token: a.accessToken })).body[0]
      expect((await api('DELETE', `/pins/${own.id}`, { token: b.accessToken })).status).toBe(404)
    })

    it('een pin uit de wachtrij die twee keer binnenkomt, wordt maar één keer opgeslagen', async () => {
      const a = await register('Vince')
      const clientId = '7e2f1c0a-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
      const body = { label: 'Bij de bar', latitude: 52.38, longitude: 4.87, clientId }
      const first = await api('POST', '/pins', { token: a.accessToken, body })
      expect(first.status).toBe(201)
      const again = await api('POST', '/pins', { token: a.accessToken, body })
      expect(again.status).toBe(200)
      expect(again.body.id).toBe(first.body.id)
      const mine = await api('GET', '/pins', { token: a.accessToken })
      expect(mine.body.filter((p: { label: string }) => p.label === 'Bij de bar')).toHaveLength(1)
    })

    it('chatten met een vriend, niet met een vreemde', async () => {
      const a = await register('Sam')
      const b = await register('Tess')
      const stranger = await register('Uma')
      await befriend(a, b)
      const sent = await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { body: '<b>hoi</b>' } })
      expect(sent.status).toBe(201)
      expect(sent.body.body).toBe('<b>hoi</b>') // opgeslagen als platte tekst; de app escapet bij tonen
      const list = await api('GET', `/messages/${a.id}`, { token: b.accessToken })
      expect(list.body).toHaveLength(1)
      expect((await api('POST', `/messages/${a.id}`, { token: stranger.accessToken, body: { body: 'hallo' } })).status).toBe(404)
      expect((await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { body: 'x'.repeat(1001) } })).status).toBe(400)
    })

    it('hetzelfde bericht opnieuw versturen (zelfde clientId) levert één bericht op', async () => {
      const a = await register('Zeno')
      const b = await register('Ruben')
      await befriend(a, b)
      const clientId = '0b7f3c2e-9a41-4d6b-8e15-5c2a9d7f1e33'
      const first = await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { body: 'Ben bij het podium', clientId } })
      expect(first.status).toBe(201)
      expect(first.body.clientId).toBe(clientId)
      // Bij slecht bereik stuurt de app het nog een keer: zelfde bericht terug, niet opnieuw opgeslagen
      const again = await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { body: 'Ben bij het podium', clientId } })
      expect(again.status).toBe(200)
      expect(again.body.id).toBe(first.body.id)
      // Een ander mag toevallig hetzelfde id gebruiken
      const reply = await api('POST', `/messages/${a.id}`, { token: b.accessToken, body: { body: 'Kom eraan', clientId } })
      expect(reply.status).toBe(201)
      const list = await api('GET', `/messages/${a.id}`, { token: b.accessToken })
      expect(list.body).toHaveLength(2)
      expect((await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { body: 'x', clientId: 'geen-uuid' } })).status).toBe(400)
    })
  })

  describe('meldingsvoorkeuren', () => {
    it('staan standaard aan en zijn aan te passen', async () => {
      const user = await login('anna@festival.test')
      const me = await api('GET', '/me', { token: user.accessToken })
      expect(me.body).toMatchObject({ notifyChat: true, notifyTimetable: true, notifyAnnouncements: true })
      const off = await api('PATCH', '/me', { token: user.accessToken, body: { notifyTimetable: false } })
      expect(off.body).toMatchObject({ notifyChat: true, notifyTimetable: false })
      await api('PATCH', '/me', { token: user.accessToken, body: { notifyTimetable: true } })
    })

    it('wie een soort uitzet krijgt die pushmelding niet, maar een noodbericht wel', async () => {
      const anna = await login('anna@festival.test')
      const bram = await login('bram@festival.test')
      const annaId = (await api('GET', '/me', { token: anna.accessToken })).body.id as string
      const bramId = (await api('GET', '/me', { token: bram.accessToken })).body.id as string
      await api('PATCH', '/me', { token: bram.accessToken, body: { notifyChat: false, notifyAnnouncements: false } })

      const db = createPool(databaseUrl!)
      try {
        await db.query(
          `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
           VALUES ($1, 'https://push.example/anna', 'p', 'a'), ($2, 'https://push.example/bram', 'p', 'a')`,
          [annaId, bramId],
        )
        const endpoints = async (kind: PushKind, urgent = false) =>
          (await pushSubscriptionsFor(db, [annaId, bramId], kind, urgent)).map((s) => s.endpoint).sort()
        expect(await endpoints('chat')).toEqual(['https://push.example/anna'])
        expect(await endpoints('timetable')).toEqual(['https://push.example/anna', 'https://push.example/bram'])
        expect(await endpoints('announcement')).toEqual(['https://push.example/anna'])
        // Nood (urgent) gaat altijd door
        expect(await endpoints('announcement', true)).toEqual(['https://push.example/anna', 'https://push.example/bram'])
      } finally {
        await db.query(`DELETE FROM push_subscriptions WHERE endpoint LIKE 'https://push.example/%'`)
        await db.end()
        await api('PATCH', '/me', { token: bram.accessToken, body: { notifyChat: true, notifyAnnouncements: true } })
      }
    })
  })

  describe('timetable', () => {
    it('programma ophalen en een persoonlijke timetable maken', async () => {
      const a = await register('Vera')
      const stages = await api('GET', '/stages', { token: a.accessToken })
      expect(stages.body).toHaveLength(4)
      const perfs = await api('GET', '/performances', { token: a.accessToken })
      expect(perfs.body.length).toBeGreaterThan(10)
      const id = perfs.body[0].id
      expect((await api('PUT', `/me/timetable/${id}`, { token: a.accessToken })).status).toBe(204)
      expect((await api('GET', '/me/timetable', { token: a.accessToken })).body.map((p: { id: string }) => p.id)).toEqual([id])
    })

    it('timetable van een vriend alleen als die deelt', async () => {
      const a = await register('Wim')
      const b = await register('Xena')
      await befriend(a, b)
      expect((await api('GET', `/friends/${b.id}/timetable`, { token: a.accessToken })).status).toBe(404)
      await api('PATCH', '/me', { token: b.accessToken, body: { shareTimetable: true } })
      expect((await api('GET', `/friends/${b.id}/timetable`, { token: a.accessToken })).status).toBe(200)
    })

    it('aanmelden voor een show: één keer, ook zonder maximum', async () => {
      const a = await register('Yara')
      const perfs = (await api('GET', '/performances', { token: a.accessToken })).body as { id: string; signupCapacity: number | null }[]
      const limited = perfs.find((p) => p.signupCapacity)!
      const normal = perfs.find((p) => !p.signupCapacity)!
      expect((await api('POST', `/performances/${limited.id}/signup`, { token: a.accessToken })).status).toBe(201)
      expect((await api('POST', `/performances/${limited.id}/signup`, { token: a.accessToken })).status).toBe(409)
      // Zonder maximum kun je je ook aanmelden, en de tweede keer is dubbel
      expect((await api('POST', `/performances/${normal.id}/signup`, { token: a.accessToken })).status).toBe(201)
      expect((await api('POST', `/performances/${normal.id}/signup`, { token: a.accessToken })).status).toBe(409)
      expect((await api('GET', '/me/signups', { token: a.accessToken })).body).toHaveLength(2)
    })
  })

  describe('beheerportal en noodberichten', () => {
    it('bezoekers kunnen geen beheerroutes gebruiken', async () => {
      const visitor = await login('anna@festival.test')
      const res = await api('POST', '/admin/announcements', {
        token: visitor.accessToken,
        body: { level: 'nood', titleNl: 'Nep', titleEn: 'Fake', bodyNl: 'Nep', bodyEn: 'Fake' },
      })
      expect(res.status).toBe(403)
      expect((await api('GET', '/admin/sos', { token: visitor.accessToken })).status).toBe(403)
    })

    it('noodbericht komt live binnen via WebSocket', async () => {
      const visitor = await login('anna@festival.test')
      const org = await login('organisatie@festival.test')
      const ws = new WebSocket(await wsUrl(visitor.accessToken))
      const received = new Promise<{ type: string; data: { titleNl: string } }>((resolve, reject) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString())
          if (msg.type === 'announcement') resolve(msg)
        })
        ws.on('error', reject)
      })
      await new Promise((resolve) => ws.on('open', resolve))
      // wachten op "hello" zodat de verbinding geregistreerd is
      await new Promise((resolve) => setTimeout(resolve, 50))
      const res = await api('POST', '/admin/announcements', {
        token: org.accessToken,
        body: { level: 'nood', titleNl: 'Onweer', titleEn: 'Storm', bodyNl: 'Zoek beschutting.', bodyEn: 'Seek shelter.' },
      })
      expect(res.status).toBe(201)
      expect((await received).data.titleNl).toBe('Onweer')
      ws.close()
      expect((await api('GET', '/announcements', { token: visitor.accessToken })).body[0].titleNl).toBe('Onweer')
    })

    it('mededeling in één taal wordt vertaald, en de pushmelding gaat in de taal van de ontvanger', async () => {
      const org = await login('organisatie@festival.test')
      const res = await api('POST', '/admin/announcements', {
        token: org.accessToken,
        body: { level: 'waarschuwing', title: 'Lange rij bij de ingang', body: 'Kom wat later.' },
      })
      expect(res.status).toBe(201)
      expect(res.body).toMatchObject({
        titleNl: 'Lange rij bij de ingang',
        titleEn: 'EN: Lange rij bij de ingang',
        bodyEn: 'EN: Kom wat later.',
        translationFailed: false,
      })
      const push = pushes.find((p) => p.message.tag === `announcement-${res.body.id}`)
      expect(push?.message).toMatchObject({
        title: { nl: 'Lange rij bij de ingang', en: 'EN: Lange rij bij de ingang' },
        body: { nl: 'Kom wat later.', en: 'EN: Kom wat later.' },
      })
      // Titel zonder tekst: geweigerd
      expect((await api('POST', '/admin/announcements', { token: org.accessToken, body: { level: 'info', title: 'Alleen titel' } })).status).toBe(400)
    })

    it('WebSocket zonder geldig ticket wordt geweigerd, en een ticket werkt maar één keer', async () => {
      const refused = (url: string) =>
        new Promise((resolve) => new WebSocket(url).on('unexpected-response', (_req, res) => resolve(res.statusCode)))
      expect(await refused(`${base.replace('http', 'ws')}/ws?ticket=onzin`)).toBe(401)
      // Het oude adres met het access-token in de URL werkt niet meer
      const visitor = await login('anna@festival.test')
      expect(await refused(`${base.replace('http', 'ws')}/ws?token=${visitor.accessToken}`)).toBe(401)
      // Zonder login geen ticket
      expect((await api('POST', '/realtime/ticket')).status).toBe(401)

      const url = await wsUrl(visitor.accessToken)
      const ws = new WebSocket(url)
      await new Promise((resolve) => ws.on('open', resolve))
      ws.close()
      expect(await refused(url)).toBe(401)
    })

    it('SOS komt bij de organisatie en kan worden afgehandeld', async () => {
      const visitor = await login('bram@festival.test')
      const org = await login('organisatie@festival.test')
      const sos = await api('POST', '/sos', { token: visitor.accessToken, body: { latitude: 52.387, longitude: 4.876, message: 'Hulp' } })
      expect(sos.status).toBe(201)
      const open = await api('GET', '/admin/sos', { token: org.accessToken })
      expect(open.body.some((s: { id: string }) => s.id === sos.body.id)).toBe(true)
      const done = await api('PATCH', `/admin/sos/${sos.body.id}`, { token: org.accessToken, body: { status: 'afgehandeld' } })
      expect(done.body.status).toBe('afgehandeld')
      expect(done.body.resolvedAt).not.toBeNull()
    })

    it('SOS geeft een urgente pushmelding aan het personeel en houdt de bezoeker op de hoogte', async () => {
      const visitor = await login('bram@festival.test')
      const org = await login('organisatie@festival.test')
      const ehbo = await login('ehbo@festival.test')
      const sos = await api('POST', '/sos', { token: visitor.accessToken, body: { message: 'Mijn vriend is onwel' } })
      const [visitorId, orgId, ehboId] = await Promise.all([idOf(visitor.accessToken), idOf(org.accessToken), idOf(ehbo.accessToken)])
      const toStaff = pushes.find((p) => p.message.tag === `sos-${sos.body.id}`)!
      expect(toStaff.message.urgent).toBe(true)
      expect(toStaff.userIds).toEqual(expect.arrayContaining([orgId, ehboId]))
      expect(toStaff.userIds).not.toContain(visitorId)
      // Geen gezondheidsinformatie op een vergrendelscherm
      expect(toStaff.message.body).not.toContain('onwel')

      const count = () => pushes.filter((p) => p.message.tag === `sos-${sos.body.id}` && p.userIds.includes(visitorId)).length
      await api('PATCH', `/admin/sos/${sos.body.id}`, { token: org.accessToken, body: { status: 'in_behandeling' } })
      expect(count()).toBe(1)
      // Nog een keer dezelfde status: geen tweede melding
      await api('PATCH', `/admin/sos/${sos.body.id}`, { token: org.accessToken, body: { status: 'in_behandeling' } })
      expect(count()).toBe(1)
      await api('PATCH', `/admin/sos/${sos.body.id}`, { token: org.accessToken, body: { status: 'afgehandeld' } })
      expect(count()).toBe(2)
    })

    it('herinnering 15 minuten voor een act in je timetable, maar één keer', async () => {
      const visitor = await login('anna@festival.test')
      const visitorId = await idOf(visitor.accessToken)
      const { rows } = await testDb.query<{ id: string }>(
        `INSERT INTO performances (stage_id, artist, starts_at, ends_at)
         SELECT id, 'Herinneringsband', now() + interval '10 minutes', now() + interval '70 minutes' FROM stages WHERE festival_id = $1 LIMIT 1
         RETURNING id`,
        [FIRST_FESTIVAL],
      )
      const performanceId = rows[0]!.id
      await testDb.query('INSERT INTO timetable_entries (user_id, performance_id) VALUES ($1, $2)', [visitorId, performanceId])
      const sent = () => pushes.filter((p) => p.message.tag === `reminder-${performanceId}`)

      expect(await sendShowReminders(testDb, testPush)).toBeGreaterThanOrEqual(1)
      expect(sent()).toHaveLength(1)
      expect(sent()[0]!).toMatchObject({ kind: 'timetable', userIds: [visitorId] })
      expect(sent()[0]!.message.body).toMatchObject({ nl: expect.stringMatching(/^Begint over (9|10) minuten bij /) })
      expect(sent()[0]!.message.body).toMatchObject({ en: expect.stringMatching(/^Starts in (9|10) minutes at /) })

      await sendShowReminders(testDb, testPush)
      expect(sent()).toHaveLength(1)

      // Verplaatst naar later: de herinnering mag opnieuw, maar pas als de nieuwe tijd dichtbij is
      const org = await login('organisatie@festival.test')
      const later = new Date(Date.now() + (REMINDER_MINUTES + 30) * 60_000)
      await api('PATCH', `/admin/performances/${performanceId}`, {
        token: org.accessToken,
        body: { startsAt: later.toISOString(), endsAt: new Date(later.getTime() + 3_600_000).toISOString() },
      })
      await sendShowReminders(testDb, testPush)
      expect(sent()).toHaveLength(1)
      await sendShowReminders(testDb, testPush, new Date(later.getTime() - 5 * 60_000))
      expect(sent()).toHaveLength(2)
      await testDb.query('DELETE FROM performances WHERE id = $1', [performanceId])
    })

    it('optreden wijzigen werkt; ongeldige tijden niet', async () => {
      const org = await login('organisatie@festival.test')
      const perf = (await api('GET', '/performances', { token: org.accessToken })).body[0]
      const delayed = await api('PATCH', `/admin/performances/${perf.id}`, { token: org.accessToken, body: { status: 'vertraagd' } })
      expect(delayed.body.status).toBe('vertraagd')
      const bad = await api('PATCH', `/admin/performances/${perf.id}`, { token: org.accessToken, body: { endsAt: '2000-01-01T00:00:00Z' } })
      expect(bad.status).toBe(400)
    })

    it('alleen een beheerder mag tickets importeren', async () => {
      // (van dit festival; de tickets horen dan ook bij dit festival)
      const org = await login('organisatie@festival.test')
      const admin = await login('beheerder@festival.test')
      const body = { tickets: [{ code: 'IMPORT-0001', validFrom: '2026-01-01T00:00:00Z', validUntil: '2030-01-01T00:00:00Z' }] }
      expect((await api('POST', '/admin/tickets/import', { token: org.accessToken, body })).status).toBe(403)
      const res = await api('POST', '/admin/tickets/import', { token: admin.accessToken, body })
      expect(res.body).toEqual({ imported: 1, skipped: 0 })
    })

    it('ticketteller: alleen aantallen van het eigen festival, niet voor bezoekers', async () => {
      const visitor = await login('anna@festival.test')
      expect((await api('GET', '/admin/tickets/stats', { token: visitor.accessToken })).status).toBe(403)

      const org = await login('organisatie@festival.test')
      const before = await api('GET', '/admin/tickets/stats', { token: org.accessToken, festival: FIRST_FESTIVAL })
      expect(before.status).toBe(200)
      expect(before.body.total).toBeGreaterThanOrEqual(50)
      expect(before.body.total).toBe(before.body.linked + before.body.available + before.body.unusable)
      expect(JSON.stringify(before.body)).not.toMatch(/DEMO-|TEST-|@/)

      await register('Lotte')
      const after = await api('GET', '/admin/tickets/stats', { token: org.accessToken, festival: FIRST_FESTIVAL })
      expect(after.body.linked).toBe(before.body.linked + 1)
      expect(after.body.available).toBe(before.body.available - 1)

      // Het tweede festival telt apart: daar zijn alleen de tien TWEE-tickets
      const admin2 = await login('beheerder2@festival.test')
      const second = await api('GET', '/admin/tickets/stats', { token: admin2.accessToken, festival: SECOND_FESTIVAL })
      expect(second.status).toBe(200)
      expect(second.body.total).toBe(10)
    })
  })

  describe('gebruikers beheren', () => {
    it('beheerder zoekt een bezoeker en maakt het ticket VIP', async () => {
      const admin = await login('beheerder@festival.test')
      const visitor = await register('Vipje')
      const found = await api('GET', '/admin/users?q=vipje', { token: admin.accessToken })
      expect(found.status).toBe(200)
      expect(found.body.map((u: { id: string }) => u.id)).toEqual([visitor.id])
      const updated = await api('PATCH', `/admin/users/${visitor.id}`, { token: admin.accessToken, body: { ticketType: 'vip' } })
      expect(updated.status).toBe(200)
      expect(updated.body).toMatchObject({ ticketType: 'vip', blocked: false })
    })

    it('blokkeren voor dit festival: geen toegang meer tot het festival, wel tot het account', async () => {
      const admin = await login('beheerder@festival.test')
      const visitor = await register('Lastpak')
      const noReason = await api('PATCH', `/admin/users/${visitor.id}`, { token: admin.accessToken, body: { blocked: true } })
      expect(noReason.status).toBe(400)
      const blocked = await api('PATCH', `/admin/users/${visitor.id}`, { token: admin.accessToken, body: { blocked: true, blockedReason: 'Te dronken' } })
      expect(blocked.body).toMatchObject({ blocked: true, blockScope: 'festival', blockedReason: 'Te dronken' })

      // Inloggen en vrienden blijven werken, het festival zelf niet meer
      const tokens = await login('lastpak@test.nl', 'een-heel-sterk-wachtwoord')
      expect((await api('GET', '/festivals', { token: tokens.accessToken })).body).toEqual([])
      expect((await api('GET', '/friends', { token: tokens.accessToken })).status).toBe(200)
      expect((await api('GET', '/stages', { token: tokens.accessToken })).status).toBe(403)

      const unblocked = await api('PATCH', `/admin/users/${visitor.id}`, { token: admin.accessToken, body: { blocked: false } })
      expect(unblocked.body).toMatchObject({ blocked: false, blockScope: null })
      expect((await api('GET', '/stages', { token: tokens.accessToken })).status).toBe(200)
    })

    it('blokkeren voor alle festivals kan alleen de eigenaar; dat logt uit en houdt inloggen tegen', async () => {
      const admin = await login('beheerder@festival.test')
      const sudo = await login('sudo@festival.test')
      const visitor = await register('Gevaar')
      const body = { blocked: true, blockedReason: 'Incident op het terrein', blockScope: 'alle' }
      expect((await api('PATCH', `/admin/users/${visitor.id}`, { token: admin.accessToken, body })).status).toBe(403)
      const blocked = await api('PATCH', `/admin/users/${visitor.id}`, { token: sudo.accessToken, festival: FIRST_FESTIVAL, body })
      expect(blocked.body).toMatchObject({ blocked: true, blockScope: 'alle' })

      // Ook het access-token dat de bezoeker nog had werkt direct niet meer
      expect((await api('GET', '/me', { token: visitor.accessToken })).status).toBe(401)
      expect((await api('POST', '/auth/refresh', { body: { refreshToken: visitor.refreshToken } })).status).toBe(401)
      const again = await api('POST', '/auth/login', { body: { email: 'gevaar@test.nl', password: 'een-heel-sterk-wachtwoord' } })
      expect(again.status).toBe(403)

      // Een beheerder van één festival kan deze blokkade niet opheffen, de eigenaar wel
      expect((await api('PATCH', `/admin/users/${visitor.id}`, { token: admin.accessToken, body: { blocked: false } })).status).toBe(403)
      expect((await api('PATCH', `/admin/users/${visitor.id}`, { token: sudo.accessToken, festival: FIRST_FESTIVAL, body: { blocked: false } })).status).toBe(200)
      await login('gevaar@test.nl', 'een-heel-sterk-wachtwoord')
    })

    it('organisatie mag bezoekers beheren, EHBO niet; personeel staat er niet tussen', async () => {
      const ehbo = await login('ehbo@festival.test')
      expect((await api('GET', '/admin/users', { token: ehbo.accessToken })).status).toBe(403)
      const org = await login('organisatie@festival.test')
      const staff = await api('GET', '/admin/users?q=beheerder@', { token: org.accessToken })
      expect(staff.status).toBe(200)
      expect(staff.body).toEqual([])
      const admin = await login('beheerder@festival.test')
      const me = await api('GET', '/me', { token: admin.accessToken })
      const res = await api('PATCH', `/admin/users/${me.body.id}`, { token: org.accessToken, body: { blocked: true, blockedReason: 'Test' } })
      expect(res.status).toBe(404)
    })
  })

  describe('meerdere festivals en rollen', () => {
    it('elk festival heeft zijn eigen programma en kaart', async () => {
      const visitor = await register('Twee')
      const before = await api('GET', '/festivals', { token: visitor.accessToken })
      expect(before.body.map((f: { id: string }) => f.id)).toEqual([FIRST_FESTIVAL])
      // Zonder ticket geen toegang tot het andere festival
      expect((await api('GET', '/stages', { token: visitor.accessToken, festival: SECOND_FESTIVAL })).status).toBe(403)

      const added = await api('POST', '/me/tickets', { token: visitor.accessToken, body: { ticketCode: 'twee-0001' } })
      expect(added.status).toBe(201)
      expect(added.body.map((f: { id: string; role: string }) => [f.id, f.role]).sort()).toEqual(
        [
          [FIRST_FESTIVAL, 'bezoeker'],
          [SECOND_FESTIVAL, 'bezoeker'],
        ].sort(),
      )
      // Hetzelfde ticket nog een keer, of een tweede ticket voor hetzelfde festival: geweigerd
      expect((await api('POST', '/me/tickets', { token: visitor.accessToken, body: { ticketCode: 'TWEE-0001' } })).status).toBe(409)
      expect((await api('POST', '/me/tickets', { token: visitor.accessToken, body: { ticketCode: 'TWEE-0002' } })).status).toBe(409)

      const first = await api('GET', '/stages', { token: visitor.accessToken, festival: FIRST_FESTIVAL })
      const second = await api('GET', '/stages', { token: visitor.accessToken, festival: SECOND_FESTIVAL })
      expect(first.body).toHaveLength(4)
      expect(second.body.map((s: { name: string }) => s.name)).toEqual(['Strandpodium'])
      const points = await api('GET', '/map-points', { token: visitor.accessToken, festival: SECOND_FESTIVAL })
      expect(points.body.map((p: { name: string }) => p.name)).toEqual(['EHBO-post strand'])
      // Een optreden van het ene festival kun je niet via het andere festival in je timetable zetten
      const perf = (await api('GET', '/performances', { token: visitor.accessToken, festival: SECOND_FESTIVAL })).body[0]
      expect((await api('PUT', `/me/timetable/${perf.id}`, { token: visitor.accessToken, festival: FIRST_FESTIVAL })).status).toBe(404)
    })

    it('vrienden zien elkaars locatie alleen op hetzelfde festival', async () => {
      const a = await register('Hier')
      const b = await register('Daar')
      await befriend(a, b)
      await api('POST', '/me/tickets', { token: a.accessToken, body: { ticketCode: 'TWEE-0003' } })
      await api('POST', '/me/tickets', { token: b.accessToken, body: { ticketCode: 'TWEE-0004' } })
      await api('PATCH', '/me', { token: a.accessToken, body: { shareLocation: true } })
      const put = await api('PUT', '/me/location', { token: a.accessToken, festival: SECOND_FESTIVAL, body: { latitude: 52.11, longitude: 4.28 } })
      expect(put.status).toBe(204)
      expect((await api('GET', '/friends/locations', { token: b.accessToken, festival: FIRST_FESTIVAL })).body).toEqual([])
      expect((await api('GET', '/friends/locations', { token: b.accessToken, festival: SECOND_FESTIVAL })).body).toHaveLength(1)
    })

    it('een afgelopen festival is voor bezoekers niet meer te zien', async () => {
      const visitor = await register('Laat')
      await api('POST', '/me/tickets', { token: visitor.accessToken, body: { ticketCode: 'TWEE-0005' } })
      const admin2 = await login('beheerder2@festival.test')
      const ended = await api('PATCH', '/admin/festival', {
        token: admin2.accessToken,
        body: { startsAt: '2020-01-01T00:00:00Z', endsAt: '2020-01-03T00:00:00Z' },
      })
      expect(ended.status).toBe(200)
      expect(ended.body.active).toBe(false)
      try {
        const list = await api('GET', '/festivals', { token: visitor.accessToken })
        expect(list.body.map((f: { id: string }) => f.id)).toEqual([FIRST_FESTIVAL])
        expect((await api('GET', '/map-points', { token: visitor.accessToken, festival: SECOND_FESTIVAL })).status).toBe(403)
        // De beheerder kan er nog wel bij
        expect((await api('GET', '/map-points', { token: admin2.accessToken })).status).toBe(200)
      } finally {
        await api('PATCH', '/admin/festival', {
          token: admin2.accessToken,
          body: { startsAt: new Date(Date.now() - 3_600_000).toISOString(), endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString() },
        })
      }
    })

    it('een beheerder kan niet bij een ander festival', async () => {
      const admin2 = await login('beheerder2@festival.test')
      expect((await api('GET', '/me', { token: admin2.accessToken })).body).toMatchObject({ role: 'beheerder', festivalId: SECOND_FESTIVAL })
      expect((await api('GET', '/admin/users', { token: admin2.accessToken, festival: FIRST_FESTIVAL })).status).toBe(403)
      // Bezoekers van het eerste festival staan niet in de lijst van het tweede
      const users = await api('GET', '/admin/users?q=anna', { token: admin2.accessToken })
      expect(users.body).toEqual([])
      // Een kaartpunt van het andere festival wijzigen kan niet
      const admin1 = await login('beheerder@festival.test')
      const point = (await api('GET', '/map-points', { token: admin1.accessToken })).body[0]
      expect((await api('PATCH', `/admin/map-points/${point.id}`, { token: admin2.accessToken, body: { name: 'Gekaapt' } })).status).toBe(404)
    })

    it('EHBO ziet SOS-meldingen maar beheert verder niets', async () => {
      const ehbo = await login('ehbo@festival.test')
      expect((await api('GET', '/me', { token: ehbo.accessToken })).body.role).toBe('ehbo')
      expect((await api('GET', '/admin/sos', { token: ehbo.accessToken })).status).toBe(200)
      const res = await api('POST', '/admin/announcements', {
        token: ehbo.accessToken,
        body: { level: 'info', titleNl: 'Nep', titleEn: 'Fake', bodyNl: 'Nep', bodyEn: 'Fake' },
      })
      expect(res.status).toBe(403)
      expect((await api('GET', '/admin/team', { token: ehbo.accessToken })).status).toBe(403)
    })

    it('wie welke rol mag uitdelen', async () => {
      const org = await login('organisatie@festival.test')
      const admin = await login('beheerder@festival.test')
      const sudo = await login('sudo@festival.test')
      const nieuw = { email: 'nieuw@festival.test', displayName: 'Nieuw', password: 'een-heel-sterk-wachtwoord' }

      // Organisatie: wel EHBO en beveiliging, geen organisatie
      expect((await api('PUT', '/admin/team', { token: org.accessToken, body: { ...nieuw, role: 'organisatie' } })).status).toBe(403)
      // Nieuw account zonder naam en wachtwoord: uitleg wat er nodig is
      expect((await api('PUT', '/admin/team', { token: org.accessToken, body: { email: nieuw.email, role: 'ehbo' } })).status).toBe(400)
      const added = await api('PUT', '/admin/team', { token: org.accessToken, body: { ...nieuw, role: 'ehbo' } })
      expect(added.status).toBe(200)
      expect(added.body).toMatchObject({ email: nieuw.email, role: 'ehbo' })
      const fresh = await login(nieuw.email, nieuw.password)
      expect((await api('GET', '/me', { token: fresh.accessToken })).body).toMatchObject({ role: 'ehbo', festivalId: FIRST_FESTIVAL })

      // Beheerder: wel organisatie, geen beheerder. Dat kan alleen sudo.
      expect((await api('PUT', '/admin/team', { token: admin.accessToken, body: { email: nieuw.email, role: 'organisatie' } })).status).toBe(200)
      expect((await api('PUT', '/admin/team', { token: admin.accessToken, body: { email: nieuw.email, role: 'beheerder' } })).status).toBe(403)
      // De organisatie kan iemand met dezelfde rol niet terugzetten of weghalen
      expect((await api('PUT', '/admin/team', { token: org.accessToken, body: { email: nieuw.email, role: 'ehbo' } })).status).toBe(403)
      expect((await api('DELETE', `/admin/team/${added.body.userId}`, { token: org.accessToken })).status).toBe(403)
      const promoted = await api('PUT', '/admin/team', { token: sudo.accessToken, festival: FIRST_FESTIVAL, body: { email: nieuw.email, role: 'beheerder' } })
      expect(promoted.body.role).toBe('beheerder')
      expect((await api('DELETE', `/admin/team/${added.body.userId}`, { token: admin.accessToken })).status).toBe(403)
      expect((await api('DELETE', `/admin/team/${added.body.userId}`, { token: sudo.accessToken, festival: FIRST_FESTIVAL })).status).toBe(204)
      // Uit het team: geen toegang meer tot het portal
      expect((await api('GET', '/admin/sos', { token: fresh.accessToken })).status).toBe(403)
    })

    it('alleen sudo beheert de eigenaren; een eigenaar mag bij elk festival en maakt festivals aan', async () => {
      const admin = await login('beheerder@festival.test')
      const sudo = await login('sudo@festival.test')
      expect((await api('GET', '/me', { token: sudo.accessToken })).body).toMatchObject({ role: 'beheerder', platformRole: 'sudo' })
      expect((await api('GET', '/admin/owners', { token: admin.accessToken })).status).toBe(403)
      expect((await api('POST', '/admin/festivals', { token: admin.accessToken, body: { name: 'Nep', startsAt: '2027-06-01T10:00:00Z', endsAt: '2027-06-03T23:00:00Z' } })).status).toBe(403)

      const owner = await register('Baas')
      const made = await api('PUT', '/admin/owners', { token: sudo.accessToken, body: { email: 'baas@test.nl' } })
      expect(made.body).toMatchObject({ userId: owner.id, platformRole: 'eigenaar' })
      const festivals = await api('GET', '/festivals', { token: owner.accessToken })
      expect(festivals.body.every((f: { role: string }) => f.role === 'beheerder')).toBe(true)
      expect(festivals.body.length).toBeGreaterThanOrEqual(2)
      // Een eigenaar mag geen eigenaren of beheerders aanwijzen
      expect((await api('PUT', '/admin/owners', { token: owner.accessToken, body: { email: 'anna@festival.test' } })).status).toBe(403)
      expect((await api('PUT', '/admin/team', { token: owner.accessToken, festival: FIRST_FESTIVAL, body: { email: 'anna@festival.test', role: 'beheerder' } })).status).toBe(403)

      const created = await api('POST', '/admin/festivals', {
        token: owner.accessToken,
        body: { name: 'Zomerfestival', startsAt: '2027-06-01T10:00:00Z', endsAt: '2027-06-03T23:00:00Z' },
      })
      expect(created.status).toBe(201)
      expect((await api('GET', '/stages', { token: owner.accessToken, festival: created.body.id })).body).toEqual([])
      const wrong = await api('POST', '/admin/festivals', { token: owner.accessToken, body: { name: 'Fout', startsAt: '2027-06-03T10:00:00Z', endsAt: '2027-06-01T10:00:00Z' } })
      expect(wrong.status).toBe(400)

      expect((await api('DELETE', `/admin/owners/${owner.id}`, { token: sudo.accessToken })).status).toBe(204)
      expect((await api('GET', '/me', { token: owner.accessToken })).body).toMatchObject({ role: 'bezoeker', platformRole: null })
    })

    it('een mededeling komt alleen aan bij het eigen festival', async () => {
      const visitor = await login('anna@festival.test')
      const admin2 = await login('beheerder2@festival.test')
      const ws = new WebSocket(await wsUrl(visitor.accessToken, FIRST_FESTIVAL))
      const types: string[] = []
      ws.on('message', (raw) => types.push(JSON.parse(raw.toString()).type))
      await new Promise((resolve) => ws.on('open', resolve))
      await new Promise((resolve) => setTimeout(resolve, 50))
      const res = await api('POST', '/admin/announcements', {
        token: admin2.accessToken,
        body: { level: 'info', titleNl: 'Alleen strand', titleEn: 'Beach only', bodyNl: 'Hoi', bodyEn: 'Hi' },
      })
      expect(res.status).toBe(201)
      await new Promise((resolve) => setTimeout(resolve, 100))
      ws.close()
      expect(types).not.toContain('announcement')
      const list = await api('GET', '/announcements', { token: visitor.accessToken })
      expect(list.body.map((a: { titleNl: string }) => a.titleNl)).not.toContain('Alleen strand')
    })

    it('WebSocket voor een festival waar je niet bij mag wordt geweigerd', async () => {
      const visitor = await login('bram@festival.test')
      const ws = new WebSocket(await wsUrl(visitor.accessToken, SECOND_FESTIVAL))
      const code = await new Promise((resolve) => ws.on('unexpected-response', (_req, res) => resolve(res.statusCode)))
      expect(code).toBe(403)
    })
  })

  describe('kaartpunten', () => {
    it('organisatie zet een punt op de kaart en bezoekers zien het', async () => {
      const org = await login('organisatie@festival.test')
      const visitor = await login('anna@festival.test')
      const created = await api('POST', '/admin/map-points', {
        token: org.accessToken,
        body: { kind: 'wifi', name: 'Wifi bij de ingang', latitude: 52.373, longitude: 4.892 },
      })
      expect(created.status).toBe(201)
      expect(created.body).toMatchObject({ kind: 'wifi', name: 'Wifi bij de ingang', description: null })

      const list = await api('GET', '/map-points', { token: visitor.accessToken })
      expect(list.status).toBe(200)
      expect(list.body.map((p: { id: string }) => p.id)).toContain(created.body.id)

      const updated = await api('PATCH', `/admin/map-points/${created.body.id}`, {
        token: org.accessToken,
        body: { description: 'Netwerk "Festival"' },
      })
      expect(updated.status).toBe(200)
      expect(updated.body.description).toBe('Netwerk "Festival"')

      expect((await api('DELETE', `/admin/map-points/${created.body.id}`, { token: org.accessToken })).status).toBe(204)
      expect((await api('DELETE', `/admin/map-points/${created.body.id}`, { token: org.accessToken })).status).toBe(404)
    })

    it('bezoekers kunnen geen kaartpunten aanpassen', async () => {
      const visitor = await login('anna@festival.test')
      const res = await api('POST', '/admin/map-points', {
        token: visitor.accessToken,
        body: { kind: 'ehbo', name: 'Nep', latitude: 52.37, longitude: 4.89 },
      })
      expect(res.status).toBe(403)
    })

    it('weigert een onbekende soort of een punt buiten de wereld', async () => {
      const org = await login('organisatie@festival.test')
      const kind = await api('POST', '/admin/map-points', { token: org.accessToken, body: { kind: 'kroeg', name: 'Bar', latitude: 52.37, longitude: 4.89 } })
      expect(kind.status).toBe(400)
      const lat = await api('POST', '/admin/map-points', { token: org.accessToken, body: { kind: 'ehbo', name: 'EHBO', latitude: 95, longitude: 4.89 } })
      expect(lat.status).toBe(400)
    })
  })

  describe('festivalinformatie', () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)])

    it('bezoekers zien de huisregels en vragen van hun eigen festival', async () => {
      const visitor = await login('anna@festival.test')
      const info = await api('GET', '/festival-info', { token: visitor.accessToken })
      expect(info.status).toBe(200)
      expect(info.body.houseRulesNl).toContain('Geen glas')
      expect(info.body.faq).toHaveLength(3)
      expect(info.body.siteMapUpdatedAt).toBeNull()
      // De vraag van het tweede festival staat er niet tussen
      expect(info.body.faq.map((f: { questionNl: string }) => f.questionNl)).not.toContain('Mag ik op het strand zwemmen?')
    })

    it('organisatie past vragen en huisregels aan; EHBO en bezoekers niet', async () => {
      const org = await login('organisatie@festival.test')
      const ehbo = await login('ehbo@festival.test')
      const body = { questionNl: 'Is er wifi?', questionEn: 'Is there wifi?', answerNl: 'Ja, bij de ingang.', answerEn: 'Yes, at the entrance.' }
      expect((await api('POST', '/admin/faq', { token: ehbo.accessToken, body })).status).toBe(403)
      const created = await api('POST', '/admin/faq', { token: org.accessToken, body })
      expect(created.status).toBe(201)
      const blank = await api('PATCH', `/admin/faq/${created.body.id}`, { token: org.accessToken, body: { answerNl: '   ' } })
      expect(blank.status).toBe(400)
      const updated = await api('PATCH', `/admin/faq/${created.body.id}`, { token: org.accessToken, body: { answerNl: 'Ja, overal.' } })
      expect(updated.body.answerNl).toBe('Ja, overal.')
      // Via een ander festival kun je deze vraag niet wijzigen
      const admin2 = await login('beheerder2@festival.test')
      expect((await api('DELETE', `/admin/faq/${created.body.id}`, { token: admin2.accessToken })).status).toBe(404)
      expect((await api('DELETE', `/admin/faq/${created.body.id}`, { token: org.accessToken })).status).toBe(204)

      const rules = { houseRulesNl: 'Geen glas.', houseRulesEn: 'No glass.' }
      expect((await api('PUT', '/admin/house-rules', { token: ehbo.accessToken, body: rules })).status).toBe(403)
      expect((await api('PUT', '/admin/house-rules', { token: org.accessToken, body: rules })).status).toBe(200)
      const info = await api('GET', '/festival-info', { token: ehbo.accessToken })
      expect(info.body.houseRulesNl).toBe('Geen glas.')
    })

    it('één veld in het portal: de taal wordt herkend en vertaald, en de vertaling is te verbeteren', async () => {
      const org = await login('organisatie@festival.test')
      // Nederlands (de taal van het account van de organisatie)
      const rules = await api('PUT', '/admin/house-rules', { token: org.accessToken, body: { houseRules: 'Geen glas op het terrein.' } })
      expect(rules.status).toBe(200)
      expect(rules.body).toEqual({ houseRulesNl: 'Geen glas op het terrein.', houseRulesEn: 'EN: Geen glas op het terrein.', translationFailed: false })
      // Verbeterde vertaling: zo opgeslagen
      const fixed = await api('PUT', '/admin/house-rules', {
        token: org.accessToken,
        body: { houseRulesNl: 'Geen glas op het terrein.', houseRulesEn: 'No glass on site.' },
      })
      expect(fixed.body.houseRulesEn).toBe('No glass on site.')
      expect((await api('GET', '/festival-info', { token: org.accessToken })).body.houseRulesEn).toBe('No glass on site.')

      // Engels wordt herkend, ook al staat het account in het Nederlands
      const faq = await api('POST', '/admin/faq', { token: org.accessToken, body: { question: 'Is there wifi?', answer: 'Yes, at the gate.' } })
      expect(faq.status).toBe(201)
      expect(faq.body).toMatchObject({ questionEn: 'Is there wifi?', questionNl: 'NL: Is there wifi?', answerNl: 'NL: Yes, at the gate.', translationFailed: false })
      // Alleen het antwoord gewijzigd: alleen dat wordt opnieuw vertaald
      const changed = await api('PATCH', `/admin/faq/${faq.body.id}`, { token: org.accessToken, body: { answer: 'Overal op het terrein.' } })
      expect(changed.body).toMatchObject({ questionEn: 'Is there wifi?', answerNl: 'Overal op het terrein.', answerEn: 'EN: Overal op het terrein.' })
      // Niet één van beide vormen: geweigerd
      expect((await api('POST', '/admin/faq', { token: org.accessToken, body: { question: 'Alleen een vraag' } })).status).toBe(400)
      await api('DELETE', `/admin/faq/${faq.body.id}`, { token: org.accessToken })
    })

    it('de assistent gebruikt de vragen van het festival', async () => {
      const visitor = await login('anna@festival.test')
      const res = await api('POST', '/chatbot', { token: visitor.accessToken, body: { question: 'Waar kan ik mijn telefoon opladen?' } })
      expect(res.body.answer).toContain('oplaadkastjes')
    })

    it('plattegrond uploaden: alleen echte afbeeldingen, en bezoekers kunnen hem ophalen', async () => {
      const org = await login('organisatie@festival.test')
      const visitor = await login('bram@festival.test')
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64')
      expect((await api('PUT', '/admin/site-map', { token: org.accessToken, body: { image: svg } })).status).toBe(400)
      const tooBig = Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024)]).toString('base64')
      expect((await api('PUT', '/admin/site-map', { token: org.accessToken, body: { image: tooBig } })).status).toBe(400)

      const uploaded = await api('PUT', '/admin/site-map', { token: org.accessToken, body: { image: png.toString('base64') } })
      expect(uploaded.status).toBe(200)
      const info = await api('GET', '/festival-info', { token: visitor.accessToken })
      expect(info.body.siteMapUpdatedAt).toBe(uploaded.body.siteMapUpdatedAt)

      const res = await fetch(`${base}/site-map`, { headers: { Authorization: `Bearer ${visitor.accessToken}` } })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('image/png')
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'")
      expect(Buffer.from(await res.arrayBuffer()).equals(png)).toBe(true)

      // Het tweede festival heeft geen plattegrond
      const admin2 = await login('beheerder2@festival.test')
      const other = await fetch(`${base}/site-map`, { headers: { Authorization: `Bearer ${admin2.accessToken}` } })
      expect(other.status).toBe(404)
    })

    it('gevonden voorwerpen: personeel registreert, bezoekers zien wat nog niet is opgehaald', async () => {
      const ehbo = await login('ehbo@festival.test')
      const visitor = await login('anna@festival.test')
      const created = await api('POST', '/admin/lost-items', { token: ehbo.accessToken, body: { description: 'Rode pet', foundWhere: 'EHBO-post' } })
      expect(created.status).toBe(201)
      expect(created.body).toMatchObject({ description: 'Rode pet', status: 'gevonden', collectedAt: null })
      expect((await api('POST', '/admin/lost-items', { token: visitor.accessToken, body: { description: 'Nep' } })).status).toBe(403)

      let list = await api('GET', '/lost-items', { token: visitor.accessToken })
      expect(list.body.map((i: { id: string }) => i.id)).toContain(created.body.id)

      const collected = await api('PATCH', `/admin/lost-items/${created.body.id}`, { token: ehbo.accessToken, body: { status: 'opgehaald' } })
      expect(collected.body.collectedAt).not.toBeNull()
      list = await api('GET', '/lost-items', { token: visitor.accessToken })
      expect(list.body.map((i: { id: string }) => i.id)).not.toContain(created.body.id)
      // Verwijderen mag EHBO niet, de organisatie wel
      expect((await api('DELETE', `/admin/lost-items/${created.body.id}`, { token: ehbo.accessToken })).status).toBe(403)
      const org = await login('organisatie@festival.test')
      expect((await api('DELETE', `/admin/lost-items/${created.body.id}`, { token: org.accessToken })).status).toBe(204)
    })
  })

  describe('drukte en chatbot', () => {
    it('IoT-meting met sleutel, zonder sleutel 401', async () => {
      const visitor = await login('anna@festival.test')
      const stage = (await api('GET', '/stages', { token: visitor.accessToken })).body[0]
      const body = { stageId: stage.id, headCount: 12000 }
      expect((await api('POST', '/iot/crowd-readings', { body })).status).toBe(401)
      expect((await api('POST', '/iot/crowd-readings', { body, headers: { 'X-Device-Key': IOT_KEY } })).status).toBe(202)
      const crowd = await api('GET', '/crowd', { token: visitor.accessToken })
      expect(crowd.body.find((c: { stageId: string }) => c.stageId === stage.id)).toMatchObject({ level: 'druk' })
    })

    it('chatbot beantwoordt een vraag over de timetable', async () => {
      const visitor = await login('anna@festival.test')
      const res = await api('POST', '/chatbot', { token: visitor.accessToken, body: { question: 'Wanneer speelt Nova Lights?' } })
      expect(res.status).toBe(200)
      expect(res.body.answer).toContain('Hoofdpodium')
    })
  })

  describe("foto's", () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)])
    // Minimale jpeg met een JFIF-segment (APP0) en een Exif-segment (APP1) met een herkenbare "GPS"-tekst
    const segment = (marker: number, payload: Buffer) => Buffer.concat([Buffer.from([0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]), payload])
    const jpegWithExif = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      segment(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0')),
      segment(0xe1, Buffer.from('Exif\0\0GPS-52.37N-4.89E')),
      Buffer.from([0xff, 0xda, 0x00, 0x04, 0x00, 0x00, 0x12, 0x34, 0xff, 0xd9]),
    ])
    const auth = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } })

    it('haalt Exif (locatie) uit een jpeg en laat de rest staan', () => {
      const clean = stripJpegMetadata(jpegWithExif)
      expect(clean.includes(Buffer.from('GPS-52.37N'))).toBe(false)
      expect(clean.includes(Buffer.from('JFIF'))).toBe(true)
      expect(clean.subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))).toBe(true)
      expect(clean.subarray(-6).equals(Buffer.from([0x00, 0x00, 0x12, 0x34, 0xff, 0xd9]))).toBe(true)
      // Geen jpeg: ongewijzigd terug
      expect(stripJpegMetadata(png).equals(png)).toBe(true)
    })

    it('vrienden delen foto\'s: alleen de twee vrienden zien ze', async () => {
      const a = await register('FotoAnna')
      const b = await register('FotoBram')
      const c = await register('FotoCas')
      await befriend(a, b)

      const up = await api('POST', '/photos', { token: a.accessToken, body: { image: jpegWithExif.toString('base64'), caption: ' Bij het podium ', friendId: b.id } })
      expect(up.status, JSON.stringify(up.body)).toBe(201)
      expect(up.body).toMatchObject({ uploadedBy: a.id, friendId: b.id, groupId: null, contentType: 'image/jpeg', caption: 'Bij het podium' })

      // De ander ziet hem in het album, met de vriend vanuit zijn eigen kant
      const list = await api('GET', `/photos?friendId=${a.id}`, { token: b.accessToken })
      expect(list.status).toBe(200)
      expect(list.body).toHaveLength(1)
      expect(list.body[0].friendId).toBe(a.id)

      const res = await fetch(`${base}/photos/${up.body.id}`, auth(b.accessToken))
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('image/jpeg')
      expect(res.headers.get('cache-control')).toContain('private')
      const bytes = Buffer.from(await res.arrayBuffer())
      expect(bytes.includes(Buffer.from('GPS-52.37N'))).toBe(false)

      // Een derde ziet niets: 404 voor foto en album, ook niet via de lijst
      expect((await fetch(`${base}/photos/${up.body.id}`, auth(c.accessToken))).status).toBe(404)
      expect((await api('GET', `/photos?friendId=${a.id}`, { token: c.accessToken })).status).toBe(404)
      expect((await fetch(`${base}/photos/${up.body.id}`)).status).toBe(401)
      // Na het verbreken van de vriendschap is de foto ook voor de ander niet meer te zien
      expect((await api('DELETE', `/friends/${b.id}`, { token: a.accessToken })).status).toBe(204)
      expect((await fetch(`${base}/photos/${up.body.id}`, auth(b.accessToken))).status).toBe(404)
    })

    it('weigert foute uploads', async () => {
      const a = await register('FotoDora')
      const b = await register('FotoEmre')
      const stranger = await register('FotoFien')
      await befriend(a, b)
      const post = (body: object) => api('POST', '/photos', { token: a.accessToken, body })
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64')
      expect((await post({ image: svg, friendId: b.id })).status).toBe(400)
      const tooBig = Buffer.concat([png, Buffer.alloc(25 * 1024 * 1024)]).toString('base64')
      expect((await post({ image: tooBig, friendId: b.id })).status).toBe(400)
      // Precies één bestemming
      expect((await post({ image: png.toString('base64') })).status).toBe(400)
      expect((await post({ image: png.toString('base64'), friendId: b.id, groupId: b.id })).status).toBe(400)
      // Geen vriend: 404, zodat je niet kunt nagaan of iemand bestaat
      expect((await post({ image: png.toString('base64'), friendId: stranger.id })).status).toBe(404)
      expect((await api('POST', '/photos', { body: { image: png.toString('base64'), friendId: b.id } })).status).toBe(401)
    })

    it('in een groep zien alleen de leden de foto, en een beheerder mag hem weghalen', async () => {
      const owner = await register('FotoGijs')
      const member = await register('FotoHan')
      const outsider = await register('FotoIris')
      const { rows } = await testDb.query<{ id: string }>("INSERT INTO groups (name, created_by) VALUES ('Festivalcrew', $1) RETURNING id", [owner.id])
      const groupId = rows[0]!.id
      await testDb.query("INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'beheerder'), ($1, $3, 'lid')", [groupId, owner.id, member.id])

      const up = await api('POST', '/photos', { token: member.accessToken, body: { image: png.toString('base64'), groupId } })
      expect(up.status, JSON.stringify(up.body)).toBe(201)
      expect(up.body).toMatchObject({ groupId, friendId: null })

      expect((await api('GET', `/photos?groupId=${groupId}`, { token: owner.accessToken })).body).toHaveLength(1)
      expect((await api('GET', `/photos?groupId=${groupId}`, { token: outsider.accessToken })).status).toBe(404)
      expect((await api('POST', '/photos', { token: outsider.accessToken, body: { image: png.toString('base64'), groupId } })).status).toBe(404)
      expect((await fetch(`${base}/photos/${up.body.id}`, auth(outsider.accessToken))).status).toBe(404)
      const res = await fetch(`${base}/photos/${up.body.id}`, auth(member.accessToken))
      expect(Buffer.from(await res.arrayBuffer()).equals(png)).toBe(true)

      // Weghalen: niet door een buitenstaander (404), wel door de beheerder
      expect((await api('DELETE', `/photos/${up.body.id}`, { token: outsider.accessToken })).status).toBe(404)
      expect((await api('DELETE', `/photos/${up.body.id}`, { token: owner.accessToken })).status).toBe(204)
      expect((await fetch(`${base}/photos/${up.body.id}`, auth(member.accessToken))).status).toBe(404)
    })

    it('alleen de uploader haalt een foto uit een album van twee vrienden weg; berichten blijven staan', async () => {
      const a = await register('FotoJan')
      const b = await register('FotoKim')
      await befriend(a, b)
      const up = await api('POST', '/photos', { token: a.accessToken, body: { image: png.toString('base64'), friendId: b.id } })
      expect((await api('DELETE', `/photos/${up.body.id}`, { token: b.accessToken })).status).toBe(403)
      // Een chatbericht met deze foto blijft staan, zonder foto
      await testDb.query("INSERT INTO messages (sender_id, recipient_id, body, kind, photo_id) VALUES ($1, $2, 'kijk!', 'foto', $3)", [a.id, b.id, up.body.id])
      expect((await api('DELETE', `/photos/${up.body.id}`, { token: a.accessToken })).status).toBe(204)
      const msg = await testDb.query<{ photo_id: string | null }>("SELECT photo_id FROM messages WHERE body = 'kijk!' AND sender_id = $1", [a.id])
      expect(msg.rows[0]!.photo_id).toBeNull()
    })

    it("herkent video's (mp4, mov, webm) en weigert heic", () => {
      const ftyp = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`), Buffer.alloc(16)])
      expect(mediaType(ftyp('isom'))).toBe('video/mp4')
      expect(mediaType(ftyp('qt  '))).toBe('video/quicktime')
      expect(mediaType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]))).toBe('video/webm')
      expect(mediaType(ftyp('heic'))).toBeNull()
      expect(mediaType(png)).toBe('image/png')
    })

    it('een foto of video in de chat: eerst uploaden, dan een bericht met photoId', async () => {
      const a = await register('MediaAnna')
      const b = await register('MediaBram')
      const c = await register('MediaCas')
      await befriend(a, b)
      await befriend(a, c)
      const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64, 1)])
      const up = await api('POST', '/photos', { token: a.accessToken, body: { image: mp4.toString('base64'), friendId: b.id } })
      expect(up.status, JSON.stringify(up.body)).toBe(201)
      expect(up.body.contentType).toBe('video/mp4')

      const sent = await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { photoId: up.body.id, body: 'Moet je zien' } })
      expect(sent.status, JSON.stringify(sent.body)).toBe(201)
      expect(sent.body).toMatchObject({ kind: 'foto', photoId: up.body.id, mediaType: 'video/mp4', body: 'Moet je zien', groupId: null, recipientId: b.id })
      // Alleen een foto, zonder tekst, mag ook
      const only = await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { photoId: up.body.id } })
      expect(only.status).toBe(201)
      expect(only.body.body).toBeNull()

      const list = await api('GET', `/messages/${a.id}`, { token: b.accessToken })
      expect(list.body.filter((m: { kind: string }) => m.kind === 'foto')).toHaveLength(2)

      // Een foto uit het album met Bram kun je niet naar Cas sturen
      expect((await api('POST', `/messages/${c.id}`, { token: a.accessToken, body: { photoId: up.body.id } })).status).toBe(404)
      // Leeg bericht: 400
      expect((await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { clientId: crypto.randomUUID() } })).status).toBe(400)
    })
  })

  describe('groepen', () => {
    it('groep maken met vrienden; alleen leden zien hem', async () => {
      const owner = await register('GroepOla')
      const friend = await register('GroepPim')
      const stranger = await register('GroepQuin')
      await befriend(owner, friend)

      // Alleen vrienden kun je toevoegen
      expect((await api('POST', '/groups', { token: owner.accessToken, body: { name: 'Crew', memberIds: [stranger.id] } })).status).toBe(404)

      const created = await api('POST', '/groups', { token: owner.accessToken, body: { name: ' Crew ', memberIds: [friend.id, friend.id, owner.id] } })
      expect(created.status, JSON.stringify(created.body)).toBe(201)
      expect(created.body).toMatchObject({ name: 'Crew', myRole: 'beheerder' })
      expect(created.body.members.map((m: { id: string; role: string }) => `${m.id}:${m.role}`).sort()).toEqual(
        [`${owner.id}:beheerder`, `${friend.id}:lid`].sort(),
      )
      const groupId = created.body.id as string

      // Systeemregels "aangemaakt" en "toegevoegd"
      const messages = await api('GET', `/groups/${groupId}/messages`, { token: friend.accessToken })
      expect(messages.body.map((m: { kind: string; systemEvent: { type: string } }) => m.systemEvent?.type).sort()).toEqual(['aangemaakt', 'toegevoegd'])

      const list = await api('GET', '/groups', { token: friend.accessToken })
      expect(list.body).toEqual([expect.objectContaining({ id: groupId, name: 'Crew', myRole: 'lid', memberCount: 2 })])
      expect((await api('GET', `/groups/${groupId}`, { token: stranger.accessToken })).status).toBe(404)
      expect((await api('GET', `/groups/${groupId}/messages`, { token: stranger.accessToken })).status).toBe(404)
      expect((await api('POST', `/groups/${groupId}/messages`, { token: stranger.accessToken, body: { body: 'hoi' } })).status).toBe(404)
    })

    it('chatten in de groep, met ongelezen berichten en een foto uit het groepsalbum', async () => {
      const a = await register('GroepRik')
      const b = await register('GroepSem')
      await befriend(a, b)
      const groupId = (await api('POST', '/groups', { token: a.accessToken, body: { name: 'Bar', memberIds: [b.id] } })).body.id as string

      const clientId = crypto.randomUUID()
      const sent = await api('POST', `/groups/${groupId}/messages`, { token: a.accessToken, body: { body: 'Wie wil er iets?', clientId } })
      expect(sent.status).toBe(201)
      expect(sent.body).toMatchObject({ groupId, recipientId: null, kind: 'tekst', body: 'Wie wil er iets?' })
      // Opnieuw verstuurd (slecht bereik): hetzelfde bericht, niet dubbel
      const again = await api('POST', `/groups/${groupId}/messages`, { token: a.accessToken, body: { body: 'Wie wil er iets?', clientId } })
      expect(again.status).toBe(200)
      expect(again.body.id).toBe(sent.body.id)

      expect((await api('GET', '/groups', { token: b.accessToken })).body[0].unread).toBe(1)
      await api('GET', `/groups/${groupId}/messages`, { token: b.accessToken })
      expect((await api('GET', '/groups', { token: b.accessToken })).body[0].unread).toBe(0)

      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 3)])
      const photo = await api('POST', '/photos', { token: b.accessToken, body: { image: png.toString('base64'), groupId } })
      const withPhoto = await api('POST', `/groups/${groupId}/messages`, { token: b.accessToken, body: { photoId: photo.body.id } })
      expect(withPhoto.status).toBe(201)
      expect(withPhoto.body).toMatchObject({ kind: 'foto', mediaType: 'image/png' })
      // Een foto uit een gesprek tussen twee vrienden hoort niet in de groep
      const pairPhoto = await api('POST', '/photos', { token: a.accessToken, body: { image: png.toString('base64'), friendId: b.id } })
      expect((await api('POST', `/groups/${groupId}/messages`, { token: a.accessToken, body: { photoId: pairPhoto.body.id } })).status).toBe(404)
    })

    it('dempen: geen pushmelding van een gedempt gesprek of een gedempte groep, wel ongelezen', async () => {
      const a = await register('DempAda')
      const b = await register('DempBen')
      await befriend(a, b)
      const chatPushes = () => pushes.filter((p) => p.message.tag === `chat-${a.id}`).length

      const muted = await api('PUT', `/friends/${a.id}/mute`, { token: b.accessToken, body: { duration: '1h' } })
      expect(muted.status).toBe(200)
      expect(Date.parse(muted.body.mutedUntil) - Date.now()).toBeGreaterThan(55 * 60_000)
      expect((await api('GET', '/friends', { token: b.accessToken })).body[0]).toMatchObject({ id: a.id, mutedUntil: muted.body.mutedUntil })
      await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { body: 'Stil?' } })
      expect(chatPushes()).toBe(0)
      // Wel ongelezen
      expect((await api('GET', '/friends', { token: b.accessToken })).body[0].unread).toBe(1)

      // Weer aan: wel een melding, met het aantal ongelezen voor het app-icoon
      expect((await api('PUT', `/friends/${a.id}/mute`, { token: b.accessToken, body: { duration: 'off' } })).body).toEqual({ mutedUntil: null })
      await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { body: 'Nu wel' } })
      expect(chatPushes()).toBe(1)
      expect(pushes.at(-1)?.message).toMatchObject({ withUnread: true, body: { nl: 'Stuurde je een bericht', en: 'Sent you a message' } })
      expect((await api('GET', '/me/unread', { token: b.accessToken })).body).toEqual({ total: 2 })
      expect((await api('POST', `/messages/${a.id}/read`, { token: b.accessToken })).status).toBe(204)
      expect((await api('GET', '/me/unread', { token: b.accessToken })).body).toEqual({ total: 0 })

      // Groep altijd dempen
      const groupId = (await api('POST', '/groups', { token: a.accessToken, body: { name: 'Stilte', memberIds: [b.id] } })).body.id as string
      const always = await api('PUT', `/groups/${groupId}/mute`, { token: b.accessToken, body: { duration: 'always' } })
      expect(always.body.mutedUntil).toMatch(/^9999-/)
      expect((await api('GET', `/groups/${groupId}`, { token: b.accessToken })).body.mutedUntil).toMatch(/^9999-/)
      expect((await api('GET', `/groups/${groupId}`, { token: a.accessToken })).body.mutedUntil).toBeNull()
      await api('POST', `/groups/${groupId}/messages`, { token: a.accessToken, body: { body: 'Hallo groep' } })
      expect(pushes.filter((p) => p.message.tag === `group-${groupId}`)).toHaveLength(0)
      expect((await api('GET', '/me/unread', { token: b.accessToken })).body).toEqual({ total: 1 })
      expect((await api('POST', `/groups/${groupId}/read`, { token: b.accessToken })).status).toBe(204)
      expect((await api('GET', '/me/unread', { token: b.accessToken })).body).toEqual({ total: 0 })
      // Geen lid of geen vriend: 404
      const stranger = await register('DempCor')
      expect((await api('PUT', `/groups/${groupId}/mute`, { token: stranger.accessToken, body: { duration: '24h' } })).status).toBe(404)
      expect((await api('PUT', `/friends/${a.id}/mute`, { token: stranger.accessToken, body: { duration: '24h' } })).status).toBe(404)
      expect((await api('PUT', `/friends/${a.id}/mute`, { token: b.accessToken, body: { duration: '2h' } })).status).toBe(400)
    })

    it('pushmelding alleen als de app niet in beeld is', async () => {
      const a = await register('ZichtAnne')
      const b = await register('ZichtBob')
      await befriend(a, b)
      const chatPushes = () => pushes.filter((p) => p.message.tag === `chat-${a.id}`).length
      const ws = new WebSocket(await wsUrl(b.accessToken))
      await new Promise((resolve) => ws.on('open', resolve))
      await new Promise((resolve) => setTimeout(resolve, 50))

      // App in beeld: de app laat het bericht zelf zien, geen pushmelding
      await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { body: 'Zie je dit?' } })
      expect(chatPushes()).toBe(0)

      // Naar de achtergrond (verbinding staat nog open): wel een pushmelding
      ws.send(JSON.stringify({ type: 'visibility', data: { visible: false } }))
      await new Promise((resolve) => setTimeout(resolve, 50))
      await api('POST', `/messages/${b.id}`, { token: a.accessToken, body: { body: 'En nu?' } })
      expect(chatPushes()).toBe(1)
      ws.close()
    })

    it('leden beheren: alleen de beheerder voegt toe of verwijdert, verlaten kan iedereen', async () => {
      const admin = await register('GroepTom')
      const lid = await register('GroepUma')
      const nieuw = await register('GroepVera')
      await befriend(admin, lid)
      await befriend(admin, nieuw)
      await befriend(lid, nieuw)
      const groupId = (await api('POST', '/groups', { token: admin.accessToken, body: { name: 'Camping', memberIds: [lid.id] } })).body.id as string

      // Een gewoon lid mag niemand toevoegen of de naam veranderen
      expect((await api('POST', `/groups/${groupId}/members`, { token: lid.accessToken, body: { userIds: [nieuw.id] } })).status).toBe(403)
      expect((await api('PATCH', `/groups/${groupId}`, { token: lid.accessToken, body: { name: 'X' } })).status).toBe(403)

      const added = await api('POST', `/groups/${groupId}/members`, { token: admin.accessToken, body: { userIds: [nieuw.id] } })
      expect(added.status).toBe(200)
      expect(added.body.members).toHaveLength(3)
      const renamed = await api('PATCH', `/groups/${groupId}`, { token: admin.accessToken, body: { name: 'Camping C' } })
      expect(renamed.body.name).toBe('Camping C')

      // Een lid kan geen ander lid verwijderen, wel zelf weggaan
      expect((await api('DELETE', `/groups/${groupId}/members/${nieuw.id}`, { token: lid.accessToken })).status).toBe(403)
      expect((await api('DELETE', `/groups/${groupId}/members/${lid.id}`, { token: lid.accessToken })).status).toBe(204)
      expect((await api('GET', `/groups/${groupId}`, { token: lid.accessToken })).status).toBe(404)

      // De laatste beheerder gaat weg: wie het langst in de groep zit wordt beheerder
      expect((await api('DELETE', `/groups/${groupId}/members/${admin.id}`, { token: admin.accessToken })).status).toBe(204)
      expect((await api('GET', `/groups/${groupId}`, { token: nieuw.accessToken })).body.myRole).toBe('beheerder')
      // Het laatste lid weg: de groep verdwijnt
      expect((await api('DELETE', `/groups/${groupId}/members/${nieuw.id}`, { token: nieuw.accessToken })).status).toBe(204)
      const { rowCount } = await testDb.query('SELECT 1 FROM groups WHERE id = $1', [groupId])
      expect(rowCount).toBe(0)
    })
  })

  describe('polsbanden, saldo en poortjes', () => {
    const iot = { 'X-Device-Key': IOT_KEY }
    /** Een willekeurige UID van 7 bytes, zoals een NTAG213 */
    const randomTag = () => [...crypto.getRandomValues(new Uint8Array(7))].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
    const pay = (tag: string, amountCents: number, extra: Record<string, unknown> = {}) =>
      api('POST', '/iot/payments', { headers: iot, body: { id: crypto.randomUUID(), festivalId: FIRST_FESTIVAL, tag, amountCents, ...extra } })
    const topup = (tag: string, amountCents: number) =>
      api('POST', '/iot/topups', { headers: iot, body: { id: crypto.randomUUID(), festivalId: FIRST_FESTIVAL, tag, amountCents } })
    const gate = (tag: string, direction: 'in' | 'uit' = 'in') =>
      api('POST', '/iot/gate-scans', { headers: iot, body: { festivalId: FIRST_FESTIVAL, tag, direction } })
    async function withBand(name: string) {
      const user = await register(name)
      const tag = randomTag()
      const res = await api('POST', '/me/wristband', { token: user.accessToken, body: { tag } })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      return { ...user, tag }
    }

    it('polsband koppelen: één eigenaar, kleine letters zijn dezelfde polsband', async () => {
      const user = await register('Polsband')
      const empty = await api('GET', '/me/wallet', { token: user.accessToken })
      expect(empty.body).toEqual({ balanceCents: 0, wristband: null, transactions: [] })
      expect((await api('POST', '/me/wristband', { token: user.accessToken, body: { tag: 'geen-hex' } })).status).toBe(400)

      const tag = randomTag()
      const linked = await api('POST', '/me/wristband', { token: user.accessToken, body: { tag } })
      expect(linked.status).toBe(200)
      expect(linked.body).toMatchObject({ balanceCents: 0, wristband: { blocked: false } })
      // Nog een keer koppelen (ook in kleine letters) is gewoon goed
      expect((await api('POST', '/me/wristband', { token: user.accessToken, body: { tag: tag.toLowerCase() } })).status).toBe(200)

      const other = await register('Polsbanddief')
      expect((await api('POST', '/me/wristband', { token: other.accessToken, body: { tag } })).status).toBe(409)
      // De UID zelf staat nergens in de database
      const { rows } = await testDb.query('SELECT uid_hash FROM wristbands WHERE user_id = $1', [user.id])
      expect(rows).toEqual([{ uid_hash: sha256(tag) }])
    })

    it('opwaarderen en betalen, dezelfde betaling telt maar één keer', async () => {
      const user = await withBand('Betaler')
      expect((await api('POST', '/iot/payments', { body: { id: crypto.randomUUID(), festivalId: FIRST_FESTIVAL, tag: user.tag, amountCents: 1 } })).status).toBe(401)
      expect((await topup(user.tag, 2000)).body.balanceCents).toBe(2000)

      const body = { id: crypto.randomUUID(), festivalId: FIRST_FESTIVAL, tag: user.tag, amountCents: 450 }
      const first = await api('POST', '/iot/payments', { headers: iot, body })
      expect(first.status).toBe(200)
      expect(first.body).toEqual({ transactionId: body.id, balanceCents: 1550 })
      // Terminal stuurt dezelfde betaling opnieuw: zelfde antwoord, niet nog een keer afgeschreven
      expect((await api('POST', '/iot/payments', { headers: iot, body })).body).toEqual(first.body)
      expect((await api('POST', '/iot/payments', { headers: iot, body: { ...body, amountCents: 999 } })).status).toBe(409)

      const tooMuch = await pay(user.tag, 5000)
      expect(tooMuch.status).toBe(402)
      expect(tooMuch.body.error).toBe('insufficient_balance')
      expect((await pay(randomTag(), 100)).status).toBe(404)

      const wallet = await api('GET', '/me/wallet', { token: user.accessToken })
      expect(wallet.body.balanceCents).toBe(1550)
      expect(wallet.body.transactions.map((t: { kind: string; amountCents: number }) => [t.kind, t.amountCents])).toEqual([
        ['betaling', 450],
        ['opwaardering', 2000],
      ])
    })

    it('offline betalen mag tot €10, ook als het saldo dan onder nul komt', async () => {
      const user = await withBand('Offline')
      await topup(user.tag, 500)
      const earlier = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
      expect((await pay(user.tag, 1500, { offline: true, occurredAt: earlier })).status).toBe(400)
      const res = await pay(user.tag, 1000, { offline: true, occurredAt: earlier })
      expect(res.status).toBe(200)
      expect(res.body.balanceCents).toBe(-500)
      // Online kan er dan niets meer af
      expect((await pay(user.tag, 1)).status).toBe(402)
      // Een online betaling van uren geleden of uit de toekomst klopt niet
      expect((await pay(user.tag, 1, { occurredAt: earlier })).status).toBe(400)
      expect((await pay(user.tag, 1, { offline: true, occurredAt: new Date(Date.now() + 3_600_000).toISOString() })).status).toBe(400)
    })

    it('polsband kwijt: blokkeren, op de blokkadelijst, nieuwe polsband houdt het saldo', async () => {
      const user = await withBand('Kwijt')
      await topup(user.tag, 1200)
      expect((await api('POST', '/me/wristband/block', { token: user.accessToken })).status).toBe(204)
      expect((await api('POST', '/me/wristband/block', { token: user.accessToken })).status).toBe(404)
      expect((await pay(user.tag, 100)).status).toBe(403)
      expect((await gate(user.tag)).body).toEqual({ allowed: false, reason: 'polsband_geblokkeerd' })

      const blocked = await api('GET', `/iot/blocked-tags?festivalId=${FIRST_FESTIVAL}`, { headers: iot })
      expect(blocked.status).toBe(200)
      expect(blocked.body.tagHashes).toContain(sha256(user.tag))
      expect((await api('GET', '/iot/blocked-tags?festivalId=fout', { headers: iot })).status).toBe(400)
      // Een geblokkeerde polsband kan niemand meer koppelen
      expect((await api('POST', '/me/wristband', { token: user.accessToken, body: { tag: user.tag } })).status).toBe(403)

      const newTag = randomTag()
      const relinked = await api('POST', '/me/wristband', { token: user.accessToken, body: { tag: newTag } })
      expect(relinked.body).toMatchObject({ balanceCents: 1200, wristband: { blocked: false } })
      expect((await pay(newTag, 200)).body.balanceCents).toBe(1000)

      // Direct een nieuwe polsband koppelen blokkeert de oude vanzelf
      await api('POST', '/me/wristband', { token: user.accessToken, body: { tag: randomTag() } })
      expect((await pay(newTag, 100)).status).toBe(403)
    })

    it('poortje: ticket nodig om naar binnen te gaan, eruit mag altijd', async () => {
      const user = await withBand('Poortje')
      expect((await gate(user.tag)).body).toEqual({ allowed: true })
      expect((await gate(randomTag())).body).toEqual({ allowed: false, reason: 'onbekende_polsband' })

      // Ticket verlopen
      await testDb.query(`UPDATE tickets SET valid_from = now() - interval '2 days', valid_until = now() - interval '1 day' WHERE user_id = $1`, [user.id])
      expect((await gate(user.tag)).body).toEqual({ allowed: false, reason: 'geen_ticket' })
      expect((await gate(user.tag, 'uit')).body).toEqual({ allowed: true })

      // Iemand van het team heeft geen ticket nodig
      await testDb.query(`INSERT INTO festival_members (festival_id, user_id, role) VALUES ($1, $2, 'beveiliging')`, [FIRST_FESTIVAL, user.id])
      expect((await gate(user.tag)).body).toEqual({ allowed: true })

      await testDb.query(`INSERT INTO festival_blocks (festival_id, user_id, reason) VALUES ($1, $2, 'test')`, [FIRST_FESTIVAL, user.id])
      expect((await gate(user.tag)).body).toEqual({ allowed: false, reason: 'geblokkeerd' })

      const { rows } = await testDb.query('SELECT direction, allowed, reason FROM gate_scans WHERE user_id = $1 ORDER BY id', [user.id])
      expect(rows.map((r) => r.reason)).toEqual([null, 'geen_ticket', null, null, 'geblokkeerd'])
    })

    it('check-in bij een podium geeft de drukte, wie doorloopt telt bij het nieuwe podium', async () => {
      const a = await withBand('Checkin-A')
      const b = await withBand('Checkin-B')
      const stages = (await api('GET', '/stages', { token: a.accessToken })).body as { id: string }[]
      const [one, two] = [stages[0]!.id, stages[1]!.id]
      const checkin = (stageId: string, tag: string) => api('POST', '/iot/checkins', { headers: iot, body: { stageId, tag } })

      const before = (await checkin(one, a.tag)).body.headCount as number
      const res = await checkin(one, b.tag)
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ stageId: one, headCount: before + 1, level: 'rustig' })
      // Nog een keer tikken telt niet dubbel
      expect((await checkin(one, b.tag)).body.headCount).toBe(before + 1)
      // B loopt door naar het tweede podium
      await checkin(two, b.tag)
      expect((await checkin(one, a.tag)).body.headCount).toBe(before)

      expect((await checkin(one, randomTag())).status).toBe(404)
      expect((await checkin(crypto.randomUUID(), a.tag)).status).toBe(400)
      const crowd = await api('GET', '/crowd', { token: a.accessToken })
      expect(crowd.body.find((c: { stageId: string }) => c.stageId === one)).toMatchObject({ headCount: before })
    })
  })

  describe('rate limiting', () => {
    it('te veel inlogpogingen geeft 429 met Retry-After', async () => {
      let last: Res | undefined
      for (let i = 0; i < 12; i++) {
        last = await api('POST', '/auth/login', {
          body: { email: 'brute@test.nl', password: 'probeer-' + i },
          headers: { 'X-Forwarded-For': '203.0.113.7' },
        })
      }
      expect(last?.status).toBe(429)
      expect(Number(last?.headers.get('retry-after'))).toBeGreaterThan(0)
    })
  })
})
