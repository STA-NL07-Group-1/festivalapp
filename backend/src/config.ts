// Alle instellingen komen uit omgevingsvariabelen (zie ../.env.example).
// In productie stoppen we direct als er iets belangrijks ontbreekt.

export interface Config {
  env: 'development' | 'test' | 'production'
  port: number
  databaseUrl: string
  jwtSecret: Uint8Array
  accessTokenTtlSeconds: number
  refreshTokenTtlDays: number
  corsOrigins: string[]
  appUrl: string
  vapid: { publicKey: string; privateKey: string; subject: string } | null
  iotDeviceKeys: Map<string, string> // sha256(sleutel) → apparaat-id
  /** Taalmodel voor de chatbot; null = de chatbot gebruikt alleen de ingebouwde FAQ */
  ai: AiConfig | null
  /** Mail via Resend; null = mails alleen in de log */
  mail: { apiKey: string; from: string } | null
  festivalTimeZone: string
  /** LibreTranslate voor het automatisch vertalen van mededelingen en info; null = niet vertalen */
  translate: { url: string; apiKey: string | null } | null
}

/**
 * Ollama: een eigen taalmodel, op de eigen server of laptop (AI_BASE_URL, geen key nodig).
 * Anthropic: een betaald taalmodel via internet (alleen AI_API_KEY).
 */
export interface AiConfig {
  provider: 'ollama' | 'anthropic'
  url: string
  apiKey: string | null
  model: string
  /** Na deze tijd valt de chatbot terug op de FAQ */
  timeoutMs: number
}

function loadAiConfig(): AiConfig | null {
  const url = process.env.AI_BASE_URL?.trim().replace(/\/+$/, '')
  const apiKey = process.env.AI_API_KEY?.trim() || null
  const model = process.env.AI_MODEL?.trim()
  const timeout = Number(process.env.AI_TIMEOUT_MS)
  if (url) {
    return { provider: 'ollama', url, apiKey, model: model || 'qwen3.5:2b', timeoutMs: timeout > 0 ? timeout : 12_000 }
  }
  if (apiKey) {
    return { provider: 'anthropic', url: 'https://api.anthropic.com', apiKey, model: model || 'claude-haiku-5-5', timeoutMs: timeout > 0 ? timeout : 15_000 }
  }
  return null
}

function required(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback
  if (!value) throw new Error(`Omgevingsvariabele ${name} ontbreekt`)
  return value
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const env = (process.env.NODE_ENV ?? 'development') as Config['env']
  const isProd = env === 'production'

  const secret = required('JWT_SECRET', isProd ? undefined : 'alleen-voor-ontwikkeling-niet-in-productie-gebruiken')
  if (isProd && secret.length < 32) throw new Error('JWT_SECRET moet minstens 32 tekens zijn')

  const vapidPublic = process.env.VAPID_PUBLIC_KEY
  const vapidPrivate = process.env.VAPID_PRIVATE_KEY

  // IOT_DEVICE_KEYS="hoofdpodium-1:<sha256-hex>,tent-2:<sha256-hex>"
  const iotDeviceKeys = new Map<string, string>()
  for (const entry of (process.env.IOT_DEVICE_KEYS ?? '').split(',').filter(Boolean)) {
    const [deviceId, hash] = entry.split(':')
    if (deviceId && hash) iotDeviceKeys.set(hash.trim().toLowerCase(), deviceId.trim())
  }

  return {
    env,
    port: Number(process.env.PORT ?? 3000),
    databaseUrl: required('DATABASE_URL', isProd ? undefined : 'postgres://festivalapp:festivalapp@localhost:5432/festivalapp'),
    jwtSecret: new TextEncoder().encode(secret),
    accessTokenTtlSeconds: Math.min(Number(process.env.ACCESS_TOKEN_TTL_SECONDS ?? 900), 900),
    refreshTokenTtlDays: Number(process.env.REFRESH_TOKEN_TTL_DAYS ?? 7),
    corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:5173,http://localhost:5174')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    appUrl: process.env.APP_URL ?? 'http://localhost:5173',
    vapid:
      vapidPublic && vapidPrivate
        ? { publicKey: vapidPublic, privateKey: vapidPrivate, subject: process.env.VAPID_SUBJECT ?? 'mailto:team@example.org' }
        : null,
    iotDeviceKeys,
    ai: loadAiConfig(),
    mail: process.env.RESEND_API_KEY
      ? { apiKey: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM ?? 'Festival Buddy <no-reply@festivalbuddy.nl>' }
      : null,
    festivalTimeZone: process.env.FESTIVAL_TIME_ZONE ?? 'Europe/Amsterdam',
    translate: process.env.TRANSLATE_URL ? { url: process.env.TRANSLATE_URL, apiKey: process.env.TRANSLATE_API_KEY || null } : null,
    ...overrides,
  }
}
