// De chatbot met een eigen taalmodel (Ollama), getest tegen een nep-Ollama (een kleine HTTP-server in de test).
// Zo testen we ook wat er gebeurt als Ollama uitvalt, te traag is of niet bereikbaar is.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, type AiConfig } from '../src/config.ts'
import { answerWithAi } from '../src/routes/chatbot.ts'

let server: Server
let url = ''
let mode: 'ok' | 'down' | 'slow' | 'think' = 'ok'
const requests: { path: string; headers: Record<string, unknown>; body: Record<string, unknown> }[] = []

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      requests.push({ path: req.url ?? '', headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> })
      if (mode === 'down') return void res.writeHead(500).end()
      const content = mode === 'think' ? '<think>even nadenken</think>De EHBO is naast het hoofdpodium.' : 'De EHBO is naast het hoofdpodium.'
      const reply = () => res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ message: { role: 'assistant', content } }))
      if (mode === 'slow') setTimeout(reply, 500)
      else reply()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => new Promise((resolve) => server.close(resolve)))
afterEach(() => {
  mode = 'ok'
  requests.length = 0
})

const ollama = (extra: Partial<AiConfig> = {}): AiConfig => ({ provider: 'ollama', url, apiKey: null, model: 'qwen3.5:2b', timeoutMs: 2_000, ...extra })
const program = [{ artist: 'Nova Lights', stage: 'Hoofdpodium', starts_at: new Date('2026-06-20T20:00:00Z'), status: 'gepland' }]
const faq = [{ question: 'Waar is de EHBO?', answer: 'Naast het hoofdpodium.' }]

describe('chatbot met Ollama', () => {
  it('stuurt de vraag met de festivalinformatie naar /api/chat en geeft het antwoord terug', async () => {
    const answer = await answerWithAi('Waar is de EHBO?', 'nl', program, 'Europe/Amsterdam', ollama(), faq)
    expect(answer).toBe('De EHBO is naast het hoofdpodium.')
    const req = requests[0]!
    expect(req.path).toBe('/api/chat')
    expect(req.body).toMatchObject({ model: 'qwen3.5:2b', stream: false, think: false })
    const [system, user] = req.body.messages as [{ role: string; content: string }, { role: string; content: string }]
    expect(system.role).toBe('system')
    expect(system.content).toContain('Nova Lights | Hoofdpodium')
    expect(system.content).toContain('Waar is de EHBO? Naast het hoofdpodium.')
    expect(user).toEqual({ role: 'user', content: 'Waar is de EHBO?' })
    expect(req.headers.authorization).toBeUndefined()
  })

  it('stuurt alleen een key mee als die is ingesteld', async () => {
    await answerWithAi('Waar is de EHBO?', 'nl', [], 'Europe/Amsterdam', ollama({ apiKey: 'test-sleutel' }))
    expect(requests[0]!.headers.authorization).toBe('Bearer test-sleutel')
  })

  it('haalt <think>-tekst uit het antwoord', async () => {
    mode = 'think'
    expect(await answerWithAi('Waar is de EHBO?', 'nl', [], 'Europe/Amsterdam', ollama())).toBe('De EHBO is naast het hoofdpodium.')
  })

  it('geeft een fout bij een storing, zodat de route terugvalt op de FAQ', async () => {
    mode = 'down'
    await expect(answerWithAi('Waar is de EHBO?', 'nl', [], 'Europe/Amsterdam', ollama())).rejects.toThrow('Ollama gaf 500')
  })

  it('geeft een fout als Ollama te traag is', async () => {
    mode = 'slow'
    await expect(answerWithAi('Waar is de EHBO?', 'nl', [], 'Europe/Amsterdam', ollama({ timeoutMs: 100 }))).rejects.toThrow()
  })

  it('geeft een fout als Ollama niet bereikbaar is', async () => {
    await expect(answerWithAi('Waar is de EHBO?', 'nl', [], 'Europe/Amsterdam', ollama({ url: 'http://127.0.0.1:1' }))).rejects.toThrow()
  })
})

describe('instellingen voor het taalmodel', () => {
  const keys = ['AI_BASE_URL', 'AI_API_KEY', 'AI_MODEL', 'AI_TIMEOUT_MS'] as const
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  const withEnv = (env: Partial<Record<(typeof keys)[number], string>>) => {
    for (const k of keys) {
      if (env[k] === undefined) delete process.env[k]
      else process.env[k] = env[k]
    }
    return loadConfig().ai
  }
  afterAll(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('zonder adres en zonder key: geen taalmodel, alleen de FAQ', () => {
    expect(withEnv({ AI_BASE_URL: '', AI_API_KEY: '', AI_MODEL: '' })).toBeNull()
  })

  it('met AI_BASE_URL: Ollama, zonder key nodig', () => {
    expect(withEnv({ AI_BASE_URL: 'http://localhost:11434/', AI_MODEL: '' })).toEqual({
      provider: 'ollama',
      url: 'http://localhost:11434',
      apiKey: null,
      model: 'qwen3.5:2b',
      timeoutMs: 12_000,
    })
  })

  it('met alleen AI_API_KEY: het betaalde model', () => {
    expect(withEnv({ AI_API_KEY: 'sk-test', AI_MODEL: 'claude-haiku-5-5', AI_TIMEOUT_MS: '9000' })).toMatchObject({
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      timeoutMs: 9_000,
    })
  })
})
