/* What stands at the right of every row of the index: how it is now, in a few words. Asked for quietly, one after the other, once the page is there. */
import { useEffect, useRef, useState } from 'react'
import { SWATCHES } from '../../../engine/colour.js'
import type { ColourConfig } from '../../../engine/colour.js'
import { draftStore, navStore, useStore } from '../../../store.js'
import { archiveSays, bridgeName, channelsSay, healthSays, howMany, inARow, known, modelWord, WORDS } from '../../../words.js'
import {
  asLgAppearance, getChannels, getHealth, getMcpBridges, getOrchestratorConfig, getPhoneRelayStatus, getRhythm, getSettings, getWeChatArchiveStatus, getTraits,
} from '../../lg-fetch.js'
import type { RhythmStatus } from '../../lg-fetch.js'
import type { SettingsViewProps } from '../../types.js'
import { draftValue, useScene } from '../kit.js'
import { colourName } from './colour-names.js'
import { SECTION_IDS } from './sections.js'
import type { Section } from './sections.js'
import { colourOf } from './tried-look.js'

type Asked = Exclude<Section, 'place' | 'colour'>

const ASK: Readonly<Record<Asked, () => Promise<string>>> = {
  persona: async () => {
    const count = (await getTraits()).traits.filter((trait) => trait.status === 'established' || trait.status === 'candidate').length
    return count > 0 ? howMany(count, '条性格特质') : ''
  },
  rhythm: async () => known((await getRhythm()).preset, WORDS.preset) ?? '',
  channels: async () => channelsSay({ ...(await getChannels()) }),
  'wechat-archive': async () => archiveSays((await getWeChatArchiveStatus()).status),
  bridges: async () => {
    const [relay, tools] = await Promise.all([getPhoneRelayStatus(), getMcpBridges()])
    const there = [relay.state === 'wss' || relay.state === 'poll' ? WORDS.bridge.phone : '', ...tools.bridges.filter((one) => one.enabled && one.connected).map((one) => bridgeName(one.id))]
    const names = [...new Set(there.filter(Boolean))]
    return names.length === 0 ? '' : names.length > 2 ? `${howMany(names.length, '项')}已连接` : `${inARow(names)}已连接`
  },
  models: async () => {
    const { models } = await getSettings()
    const name = modelWord(models.lanes.chat.routes[0]?.model, models.catalog)
    return name && `${name} 优先`
  },
  swarm: async () => {
    const count = (await getOrchestratorConfig()).specialists.filter((helper) => helper.enabled).length
    return count > 0 ? `${howMany(count, '位')}已启用` : '暂无启用的帮手'
  },
  health: async () => healthSays(await getHealth()),
}
const ORDER = SECTION_IDS.filter((id): id is Asked => id !== 'place' && id !== 'colour')
/** Older than this it is asked again when one comes back to the page. */
const FRESH_FOR = 60_000

function sayColour(colour: ColourConfig): string {
  if (colour.way === 'auto') return WORDS.colourWay.auto
  return colourName(colour, SWATCHES)
}

export function useValues(props: SettingsViewProps, section: Section): Readonly<Record<Section, string>> {
  const [answers, setAnswers] = useState<Partial<Record<Asked, string>>>({})
  const here = useStore(navStore, (state) => state.view === 'settings')
  const drafts = useStore(draftStore, (state) => state)
  const waiting = Object.keys(drafts).length > 0
  const asked = useRef(0)

  useEffect(() => {
    if (!here || Date.now() - asked.current < FRESH_FOR) return undefined
    let on = true
    const begin = setTimeout(async () => {
      asked.current = Date.now()
      for (const id of ORDER) {
        const words = await ASK[id]().catch(() => undefined)
        if (!on) return
        if (words !== undefined) setAnswers((now) => (now[id] === words ? now : { ...now, [id]: words }))
      }
    }, 420) // the page arrives first
    return () => {
      on = false
      clearTimeout(begin)
      asked.current = 0
    }
  }, [here])

  // what is open may just have been changed: ask for that one again on leaving it, and after saving
  const open = useRef(section)
  useEffect(() => {
    const id = open.current
    open.current = section
    if (waiting || id === 'place' || id === 'colour' || asked.current === 0) return
    ASK[id]().then((words) => setAnswers((now) => (now[id] === words ? now : { ...now, [id]: words })), () => undefined)
  }, [section, waiting])

  const { current } = useScene(props)
  const prefs = asLgAppearance(props.appearance)?.livingGlass
  const pace = draftValue<RhythmStatus | null>(drafts, 'rhythm.pace', null)
  return {
    persona: '', 'wechat-archive': '', channels: '', bridges: '', models: '', swarm: '', health: '',
    ...answers,
    rhythm: (pace && known(pace.preset, WORDS.preset)) ?? answers.rhythm ?? '',
    place: current.title,
    colour: props.appearance ? sayColour(colourOf(prefs, drafts)) : '',
  }
}
