import { afterEach, describe, expect, it, vi } from 'vitest'
import { canReadAloud, getRecognition, listen, readAloud, speechLang, type Recognition } from './speech'

/** Nep-SpeechRecognition: onthoudt het laatst gemaakte object, zodat de test events kan afvuren */
const created: FakeRecognition[] = []
class FakeRecognition implements Recognition {
  lang = ''
  interimResults = true
  maxAlternatives = 5
  onresult: Recognition['onresult'] = null
  onend: Recognition['onend'] = null
  onerror: Recognition['onerror'] = null
  start = vi.fn()
  abort = vi.fn()
  constructor() {
    created.push(this)
  }
}
const last = () => created.at(-1)!

const handlers = () => ({ onText: vi.fn(), onEnd: vi.fn(), onError: vi.fn() })

describe('spraakbediening', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('vindt spraakherkenning, ook met webkit-voorvoegsel, en anders niets (Firefox)', () => {
    expect(getRecognition({ SpeechRecognition: FakeRecognition })).toBe(FakeRecognition)
    expect(getRecognition({ webkitSpeechRecognition: FakeRecognition })).toBe(FakeRecognition)
    expect(getRecognition({})).toBeUndefined()
  })

  it('weet of de browser kan voorlezen', () => {
    expect(canReadAloud({ speechSynthesis: {} })).toBe(true)
    expect(canReadAloud({})).toBe(false)
  })

  it('luistert in de taal van de bezoeker', () => {
    expect(speechLang('nl')).toBe('nl-NL')
    expect(speechLang('en')).toBe('en-GB')
    listen(FakeRecognition, 'en', handlers())
    expect(last().lang).toBe('en-GB')
    expect(last().interimResults).toBe(false)
    expect(last().start).toHaveBeenCalledOnce()
  })

  it('geeft de herkende tekst door en meldt het einde', () => {
    const h = handlers()
    listen(FakeRecognition, 'nl', h)
    last().onresult?.({ results: [[{ transcript: '  Waar is de EHBO?  ' }]] })
    last().onend?.()
    expect(h.onText).toHaveBeenCalledWith('Waar is de EHBO?')
    expect(h.onEnd).toHaveBeenCalledOnce()
  })

  it('negeert een leeg resultaat', () => {
    const h = handlers()
    listen(FakeRecognition, 'nl', h)
    last().onresult?.({ results: [[{ transcript: '   ' }]] })
    last().onresult?.({ results: [] })
    expect(h.onText).not.toHaveBeenCalled()
  })

  it('niets zeggen of zelf stoppen is geen fout, geen microfoon wel', () => {
    const h = handlers()
    listen(FakeRecognition, 'nl', h)
    last().onerror?.({ error: 'no-speech' })
    last().onerror?.({ error: 'aborted' })
    expect(h.onError).not.toHaveBeenCalled()
    last().onerror?.({ error: 'not-allowed' })
    expect(h.onError).toHaveBeenCalledOnce()
  })

  it('kan het luisteren stoppen', () => {
    const stop = listen(FakeRecognition, 'nl', handlers())
    stop()
    expect(last().abort).toHaveBeenCalledOnce()
  })

  it('leest voor in de juiste taal en stopt eerst het vorige antwoord', () => {
    vi.stubGlobal(
      'SpeechSynthesisUtterance',
      class {
        lang = ''
        text: string
        constructor(text: string) {
          this.text = text
        }
      },
    )
    const synth = { cancel: vi.fn(), speak: vi.fn() }
    readAloud('De EHBO is naast het hoofdpodium.', 'nl', synth as unknown as SpeechSynthesis)
    expect(synth.cancel).toHaveBeenCalledOnce()
    expect(synth.speak).toHaveBeenCalledWith(expect.objectContaining({ text: 'De EHBO is naast het hoofdpodium.', lang: 'nl-NL' }))
  })
})
