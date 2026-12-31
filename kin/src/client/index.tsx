/** Browser half: KIN's sidebar entry and her page (chat, little world, settings). */
import { installKinFavicon, KinBirdMark } from './lg/art/index.js'
import type { Context } from '@deepseek-ai/cordis'
import healthCss from './health.css'
import calendarCss from './calendar.css'
import channelsCss from './channels.css'
import chatCss from './chat.css'
import contactCss from './contact.css'
import css from './kin.css'
import stewardCss from './steward.css'
import swarmStudioCss from './steward/swarm-studio.css'
import talkCss from './talk.css'
import lgTokens from '../lg-styles/tokens.css'
import lgMaterial from '../lg-styles/material.css'
import lgMenu from '../lg-styles/menu.css'
import lgShell from '../lg-styles/shell.css'
import lgPresence from '../lg-styles/presence.css'
import lgDialogue from '../lg-styles/dialogue.css'
import lgAlmanac from '../lg-styles/almanac.css'
import lgStudio from '../lg-styles/studio.css'
import lgSettings from '../lg-styles/settings.css'
import { createPage } from './Page.js'

/** Her stylesheets: the page's own, then one per feature (each feature imports its own .css and adds it here). */
const STYLES = [css, healthCss, channelsCss, talkCss, stewardCss, contactCss, chatCss, calendarCss, swarmStudioCss]

export const LIVING_GLASS_STYLES = [lgTokens, lgMaterial, lgMenu, lgShell, lgPresence, lgDialogue, lgAlmanac, lgStudio, lgSettings]
export const LIVING_GLASS_CSS = LIVING_GLASS_STYLES.join('\n')

export const name = 'kin-client'
export const inject = ['slots', 'sessions']

export function apply(ctx: Context) {
  ctx.effect(() => {
    if (typeof document === 'undefined' || !document.head?.append || typeof document.createElement !== 'function') return () => {}
    const style = document.createElement('style')
    style.dataset.kin = ''
    style.textContent = STYLES.join('\n')
    document.head.append(style)
    return () => style.remove?.()
  }, 'kin styles')
  ctx.effect(() => installKinFavicon(), 'kin favicon')

  const Page = createPage(ctx, { lgCss: LIVING_GLASS_CSS })
  const slots = (ctx as any).slots

  ctx.effect(() => slots.inject('main', () => slots.register({ name: 'main', key: 'kin' }, Page)), 'kin page')

  ctx.effect(() => slots.inject('sidebar.panellist', () => slots.register({
    name: 'sidebar.panellist', id: 'kin', label: 'KIN', order: 5,
  }, KinIcon)), 'kin sidebar entry')
}

function KinIcon({ size = 16, active }: { size?: number; active?: boolean }) {
  return <KinBirdMark size={size} active={active} />
}
