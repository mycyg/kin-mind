/* What is said in the room, a line or a few each. All of them are remembered, so that a poll that brought nothing new draws nothing. */
import { memo } from 'react'
import type { LgWork, LgWorkRoomMessage as Message, SpecialistQuota, WorkFile } from '../../lg-fetch.js'
import { RichText } from '../../../../RichText.js'
import type { RichTextOptions } from '../../../../RichText.js'
import { KinWordmark, coloursOf } from '../../../art/index.js'
import { GlassButton, GlassIcon } from '../../../ui/Controls.js'
import type { IconName } from '../../../ui/Controls.js'
import { Phrases } from '../../../ui/Phrases.js'
import { More } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { Fold } from '../../../ui/Quiet.js'
import { beside, fileKind, fileWord, helperName, howMany, inARow, known, plainly, sayTime, WORDS } from '../../../words.js'
import type { FileKind, Profiles } from '../../../words.js'
import { EVERYONE } from './drafts.js'
import { FaceOf, isKin } from './faces.js'
import { addressOf, decisionSays, speakerOf } from './story.js'

const PICTURE: Partial<Record<FileKind, IconName>> = { patch: 'branch', image: 'photo', video: 'play', audio: 'phones', archive: 'archive' }

/** Something was made: a piece of glass that opens it. */
export function Tile({ file, open }: { file: WorkFile; open: () => void }) {
  return <button type="button" className="tile" data-path={file.path} onClick={open}>
    <span className="tile-pic"><GlassIcon name={PICTURE[fileKind(file.name)] ?? 'file'} /></span>
    <span><b>{fileWord(file.name)}</b><small>{file.name}</small></span>
    <GlassIcon name="chev-right" size={15} />
  </button>
}

const toWhom = (target: string | undefined, profiles: Profiles) => !target ? '' : target === EVERYONE ? '给大家' : beside('给', helperName(target, profiles))

interface SaidProps {
  id: string
  message: Message
  text: string
  /** The same one goes on speaking: no face and no name again. */
  goesOn: boolean
  /** The words it answers or passes on. */
  quotedBy?: string
  quoted?: string
  quotedSeq?: number
  quotedId?: string
  jump: (seq: number) => void
  profiles: Profiles
  files: readonly WorkFile[]
  rich: RichTextOptions
  openFile: (path: string) => void
  menuOf: (message: Message) => MenuList
}

export const Said = memo(function Said({ id, message, text, goesOn, quotedBy, quoted, quotedSeq, quotedId, jump, profiles, files, rich, openFile, menuOf }: SaidProps) {
  const name = helperName(message.specialistId, profiles), to = toWhom(addressOf(message), profiles)
  const more = <More className="msg-more" label={beside(name, '的这句话')} items={() => menuOf(message)} width={208} />
  return <article className="msg" data-from={speakerOf(message)} data-goes-on={goesOn ? '' : undefined} data-by={isKin(message.specialistId) ? 'kin' : message.specialistId} data-key={id} data-seq={message.seq} aria-label={goesOn ? name : undefined} tabIndex={-1}>
    {!goesOn && <FaceOf id={message.specialistId} profiles={profiles} />}
    {!goesOn && <header><b>{isKin(message.specialistId) ? <KinWordmark /> : name}</b>{to && <small>{message.kind === 'relay' ? '转发给' + to : to}</small>}<time>{sayTime(message.timestamp)}</time>{more}</header>}
    <div className="says">
      {quoted && quotedSeq !== undefined && <button type="button" className="msg-quote" style={coloursOf(isKin(quotedId) ? 'kin' : quotedId!)} onClick={() => jump(quotedSeq)}><b>{isKin(quotedId) ? <KinWordmark /> : quotedBy}</b>{quoted}</button>}
      <div className="msg-text"><RichText text={text} {...rich} /></div>
      {files.map((file) => <Tile key={file.path} file={file} open={() => openFile(file.path)} />)}
      <Nods ids={message.agrees} profiles={profiles} />
    </div>
    {goesOn && more}
  </article>
})

/** Whoever thinks so too puts their small face under it. */
function Nods({ ids, profiles }: { ids: readonly string[] | undefined; profiles: Profiles }) {
  if (!ids?.length) return null
  return <span className="nods" role="img" aria-label={beside(inARow(ids.map((id) => helperName(id, profiles))), '也这么想')}>
    {ids.map((id) => <FaceOf key={id} id={id} profiles={profiles} />)}<span>也这么想</span>
  </span>
}

interface OwnProps {
  id: string
  goesOn: boolean
  seq?: number
  /** Whom it was for: a target as the backend has it, or EVERYONE. */
  target?: string
  at?: string
  text: string
  profiles: Profiles
  rich: RichTextOptions
  /** Why it has not arrived. It says so where it stands, and nothing of it is lost. */
  lost?: string
  again?: () => void
  back?: () => void
}

/** One's own words. They stay the same element when the backend's line takes the place of what was said a moment ago. */
export const Own = memo(function Own({ id, goesOn, seq, target, at, text, profiles, rich, lost, again, back }: OwnProps) {
  const to = toWhom(target, profiles)
  return <article className="msg" data-from="you" data-goes-on={goesOn ? '' : undefined} data-key={id} data-seq={seq} tabIndex={-1}>
    <div className="said">{to && <span className="said-to">{to}</span>}<RichText text={text} {...rich} /></div>
    {lost ? <span className="msg-lost" role="alert">{lost}
      <button type="button" className="link" onClick={again}>再试一次</button><button type="button" className="link" onClick={back}>重新编辑</button></span>
      : <time>{sayTime(at)}</time>}
  </article>
})

export function Decision({ id, seq, ok, says, action }: { id: string; seq?: number; ok: boolean | null; says: string; action?: { label: string; run: () => void } }) {
  return <p className="decision" data-key={id} data-seq={seq} data-ok={ok ? '' : undefined} data-no={ok === false ? '' : undefined}>
    <i aria-hidden="true"><GlassIcon name={ok ? 'check' : ok === false ? 'close' : 'info'} size={13} /></i><span><Phrases text={says} /></span>
    {action && <GlassButton tone="bare" className="decision-act" onClick={action.run}>{action.label}</GlassButton>}
  </p>
}

interface DecidedProps {
  id: string
  /** The backend's own line about it; until it comes, `ok` and `says` stand for it. */
  message?: Message
  ok?: boolean
  says?: string
  profiles: Profiles
  action?: { label: string; run: () => void }
}

export const Decided = memo(function Decided({ id, message, ok, says, profiles, action }: DecidedProps) {
  const decision = message?.approval?.decision
  return <Decision id={id} seq={message?.seq} ok={decision === 'allow' ? true : decision === 'deny' ? false : decision ? null : !!ok} says={says ?? (message ? decisionSays(message, profiles) : '')} action={action} />
})

/** What somebody did on the way: one step is a line, several fold into one. */
export const Did = memo(function Did({ id, steps, profiles }: { id: string; steps: readonly Message[]; profiles: Profiles }) {
  const who = [...new Set(steps.map((step) => helperName(step.specialistId, profiles)))]
  const lines = steps.map((step) => ({ seq: step.seq, name: helperName(step.specialistId, profiles), says: plainly(step.message), at: sayTime(step.timestamp) })).filter((line) => line.says)
  const [only] = lines
  if (!only) return null
  const full = (line: typeof only) => line.says.startsWith(line.name) ? line.says : beside(line.name, line.says)
  return <div className="did" data-key={id} data-seq={steps[0]?.seq}>
    {lines.length === 1 ? <p>{full(only)}</p>
      : <Fold label={who.length === 1 ? beside(who[0]!, '做了', howMany(lines.length, '步')) : beside('一路做了', howMany(lines.length, '步'))}>
        <ol>{lines.map((line) => <li key={line.seq}><time>{line.at}</time><span>{who.length === 1 && line.says.startsWith(line.name) ? line.says.slice(line.name.length).trim() : who.length === 1 ? line.says : full(line)}</span></li>)}</ol>
      </Fold>}
  </div>
})

/** Somebody at work: the light in their glass is on, and one line says what they are doing. */
export function AtWork({ id, name, says, profiles, quota, menu }: { id: string; name: string; says: string; profiles: Profiles; quota?: SpecialistQuota; menu?: MenuList }) {
  return <article className="msg worker" data-from={isKin(id) ? 'kin' : 'helper'} data-by={id} data-helper={id} data-key={'at-work-' + id} style={coloursOf(isKin(id) ? 'kin' : id)}>
    <FaceOf id={id} profiles={profiles} quota={quota} busy />
    <div className="says"><span><b>{isKin(id) ? <KinWordmark /> : name}</b>{says.startsWith('：') ? '' : ' '}{says}<span className="hops" aria-hidden="true"><i /><i /><i /></span></span>
      {menu && <More className="msg-more" label={beside(name, '当前任务')} items={menu} width={236} />}
    </div>
  </article>
}

export interface Count { did: string; done: string; all: string; unit: string }
const COUNT = /([\u3400-\u9fff]{0,6})\s*(\d[\d,]*)\s*[/／]\s*(\d[\d,]*)\s*([\u3400-\u9fff]?)/
/** "已整理 1,210 / 3,310 张照片" has a number in it that is worth reading large. */
export function countIn(progress: string | undefined): Count | null {
  const [, did = '', done, all, unit = ''] = COUNT.exec(progress ?? '') ?? []
  const [n, total] = [done, all].map((text) => Number(text?.replaceAll(',', '')))
  return done && all && total! > 1 && n! <= total! ? { did, done, all, unit } : null
}
export function Tally({ count }: { count: Count }) {
  const { did, done, all, unit } = count
  return <p className="tally" data-key="tally">{did && <span>{did}</span>}<b className="numeral">{done}</b><span>{unit}，共 {all} {unit}</span></p>
}

/** A team that has a plan of its own: what is in it, and how far each part is. */
export function Board({ crew, profiles }: { crew: NonNullable<LgWork['crew']>; profiles: Profiles }) {
  const tasks = crew.tasks.filter((task) => task.status !== 'deleted' && plainly(task.title))
  if (!tasks.length) return null
  return <section className="board" data-key="board" aria-label="任务计划"><h3>任务计划</h3>
    <ul>{tasks.map((task, index) => <li key={index} data-status={task.status}>
      <i aria-hidden="true">{task.status === 'completed' && <GlassIcon name="check" size={12} />}</i>
      <span>{plainly(task.title)}{task.owner && <small>{helperName(task.owner, profiles)}</small>}</span><small>{known(task.status, WORDS.crewTask)}</small>
    </li>)}</ul>
  </section>
}
