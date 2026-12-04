// Spraakbediening voor de festivalassistent (Open Learning — Dean), zie issue #32.
// Spraakherkenning (Web Speech API) werkt in Chrome, Edge en Safari, niet in Firefox:
// daar verbergt de app de microfoonknop en kan de bezoeker gewoon typen (FR-43).
// Er wordt pas opgenomen na een druk op de knop, en er wordt niets bewaard (NFR-18).
import type { Locale } from './format'

/** Het deel van SpeechRecognition dat we gebruiken. TypeScript kent deze API niet standaard. */
export interface Recognition {
  lang: string
  interimResults: boolean
  maxAlternatives: number
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
  onend: (() => void) | null
  onerror: ((event: { error: string }) => void) | null
  start: () => void
  abort: () => void
}
export type RecognitionClass = new () => Recognition

type SpeechWindow = { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass }

/** SpeechRecognition van deze browser, of undefined als de browser geen spraakherkenning heeft */
export function getRecognition(win: object = window): RecognitionClass | undefined {
  const w = win as SpeechWindow
  return w.SpeechRecognition ?? w.webkitSpeechRecognition
}

/** Kan deze browser tekst voorlezen? */
export const canReadAloud = (win: object = window) => 'speechSynthesis' in win

export const speechLang = (locale: Locale) => (locale === 'nl' ? 'nl-NL' : 'en-GB')

export interface ListenHandlers {
  onText: (text: string) => void
  onEnd: () => void
  onError: () => void
}

/** Luistert één keer naar een vraag. Geeft een functie terug die het luisteren stopt. */
export function listen(Recognition: RecognitionClass, locale: Locale, handlers: ListenHandlers): () => void {
  const recognition = new Recognition()
  recognition.lang = speechLang(locale)
  recognition.interimResults = false
  recognition.maxAlternatives = 1
  recognition.onresult = (event) => {
    const text = event.results[0]?.[0]?.transcript.trim()
    if (text) handlers.onText(text)
  }
  recognition.onend = handlers.onEnd
  // "no-speech" en "aborted" zijn geen fout: de bezoeker zei niets of stopte zelf
  recognition.onerror = (event) => {
    if (event.error !== 'no-speech' && event.error !== 'aborted') handlers.onError()
  }
  recognition.start()
  return () => recognition.abort()
}

/** Leest een tekst voor (FR-40). Een vorig antwoord dat nog wordt voorgelezen, stopt eerst. */
export function readAloud(text: string, locale: Locale, synth: SpeechSynthesis = window.speechSynthesis): void {
  synth.cancel()
  const utterance = new SpeechSynthesisUtterance(text)
  utterance.lang = speechLang(locale)
  synth.speak(utterance)
}
