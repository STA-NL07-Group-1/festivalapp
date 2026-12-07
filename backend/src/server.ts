// Startpunt van de backend: `npm run dev` (met herstart bij wijzigingen) of `npm start`.
import { createApp, createHttpServer } from './app.ts'
import { loadConfig } from './config.ts'
import { createPool } from './db.ts'
import { resolveSocket } from './festival.ts'
import { createPush } from './push.ts'
import { attachRealtime } from './realtime.ts'
import { sendShowReminders } from './reminders.ts'

const config = loadConfig()
const db = createPool(config.databaseUrl)
const push = createPush(db, config.vapid)
const { handler, deps } = createApp({ db, config, push })
const server = createHttpServer(handler)
deps.realtime = attachRealtime(server, {
  corsOrigins: config.corsOrigins,
  redeemTicket: deps.wsTickets.redeem,
  resolve: (userId, festivalId) => resolveSocket(db, userId, festivalId),
})

// Privacy: verlopen locaties en vriendcodes elke minuut opruimen
const cleanup = setInterval(() => {
  db.query('DELETE FROM locations WHERE expires_at < now()').catch((e) => console.error('[cleanup]', e))
  db.query(`DELETE FROM friend_codes WHERE expires_at < now() - interval '1 day'`).catch((e) => console.error('[cleanup]', e))
  db.query(`DELETE FROM sessions WHERE expires_at < now() - interval '1 day'`).catch((e) => console.error('[cleanup]', e))
  db.query(`DELETE FROM email_tokens WHERE expires_at < now() - interval '1 day'`).catch((e) => console.error('[cleanup]', e))
}, 60_000)

// Herinneringen 15 minuten voor een optreden (timetable en aanmeldingen)
const reminders = setInterval(() => {
  sendShowReminders(db, push).catch((e) => console.error('[herinneringen]', e))
}, 60_000)

server.listen(config.port, () => {
  console.log(`Festivalapp-API draait op http://localhost:${config.port} (${config.env})`)
  if (!push.enabled) console.log('  Pushmeldingen staan uit: zet VAPID_PUBLIC_KEY en VAPID_PRIVATE_KEY in .env')
  if (!config.ai) console.log('  Chatbot gebruikt de ingebouwde FAQ: zet AI_BASE_URL (Ollama) of AI_API_KEY in .env voor een taalmodel')
  else console.log(`  Chatbot gebruikt ${config.ai.provider} (${config.ai.model}); valt terug op de FAQ als dat niet werkt`)
  if (!deps.translator.enabled) console.log('  Mededelingen en info worden niet vertaald: zet TRANSLATE_URL in .env')
  if (!deps.mailer.enabled) console.log('  Mails komen alleen in de log: zet RESEND_API_KEY in .env om ze echt te versturen')
})

function shutdown() {
  console.log('Afsluiten…')
  clearInterval(cleanup)
  clearInterval(reminders)
  deps.realtime.close()
  server.close(() => {
    void db.end().then(() => process.exit(0))
  })
  setTimeout(() => process.exit(1), 10_000).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
