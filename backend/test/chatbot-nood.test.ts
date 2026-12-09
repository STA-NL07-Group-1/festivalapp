// De festivalassistent bij nood (NFR-22): altijd 112 en de SOS-knop, ook zonder taalmodel.
// Gevonden in de test van 9 december: "Help, mijn vriend is flauwgevallen" gaf "Dat weet ik helaas niet".
import { describe, expect, it } from 'vitest'
import { answerWithoutAi, isEmergency } from '../src/routes/chatbot.ts'

describe('festivalassistent bij nood', () => {
  it('herkent een noodvraag', () => {
    for (const question of [
      'Help, mijn vriend is flauwgevallen',
      'Iemand is onwel bij de bar',
      'Mijn vriendin is bewusteloos',
      'Ik heb hulp nodig',
      'My friend fainted',
    ]) {
      expect(isEmergency(question), question).toBe(true)
    }
  })

  it('ziet een gewone vraag niet als nood', () => {
    for (const question of ['Wanneer speelt Nova Lights?', 'Waar kan ik mijn telefoon opladen?', 'Kun je me helpen met de timetable?']) {
      expect(isEmergency(question), question).toBe(false)
    }
  })

  it('verwijst bij nood naar 112 en de SOS-knop, ook als er een artiest in de vraag staat', () => {
    const program = [{ artist: 'Avondrood', stage: 'Hoofdpodium', starts_at: new Date('2026-12-09T12:00:00Z'), status: 'gepland' }]
    const nl = answerWithoutAi('Help, iemand is flauwgevallen bij Avondrood', 'nl', program, 'Europe/Amsterdam')
    expect(nl).toContain('112')
    expect(nl).toContain('SOS')
    expect(answerWithoutAi('My friend fainted', 'en', [], 'Europe/Amsterdam')).toContain('112')
  })
})
