/* How she is: one ring, one sentence, and only what needs a hand. */
import { useRef, useState } from 'react'
import { BeadFace } from '../../../art/index.js'
import { GlassButton } from '../../../ui/Controls.js'
import { enter, isDomElement, isReducedMotion } from '../../../ui/motion.js'
import { checkedSays, healthSays, howMany, human, nowSays, sayAgo, sayWhen } from '../../../words.js'
import { checkHealth, getHealth, type HealthData, type HealthProblem } from '../../lg-fetch.js'
import { More, useRead, type SectionProps } from '../kit.js'
import { useDoing } from '../work/doing.js'
import { Reading, Turning } from '../work/parts.js'
import { Lately, Pace } from './Lately.js'
import { Night } from './Night.js'
import { Rest } from './Rest.js'

const PIECES = 6
const RADIUS = 42, MIDDLE = 48, GAP = 5
const pieceOf = (index: number): string => {
  const at = (degrees: number): string => { const angle = degrees * Math.PI / 180; return `${(MIDDLE + RADIUS * Math.cos(angle)).toFixed(2)} ${(MIDDLE + RADIUS * Math.sin(angle)).toFixed(2)}` }
  const start = index * (360 / PIECES) - 90
  return `M${at(start + GAP)}A${RADIUS} ${RADIUS} 0 0 1 ${at(start + 360 / PIECES - GAP)}`
}
const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })
/** From one piece of the ring to the next while it is looked over. */
const STEP = 190
const A_WHILE = 120_000

export function Health({ depth, onNavigate, paneRef }: SectionProps) {
  const read = useRead(getHealth, 30_000)
  return <Reading read={read} lines={5}>{(health) => <>
    <Ring health={health} accept={read.accept}/>
    <Rest frozen={health.frozen} accept={read.accept} reload={read.reload}/>
    <Night onNavigate={onNavigate}/>
    <Pace replies={health.replies}/>
    <More depth={depth}><Lately health={health} paneRef={paneRef}/></More>
  </>}</Reading>
}

function Ring({ health, accept }: { health: HealthData; accept: (next: HealthData) => void }) {
  const { doing, run } = useDoing()
  /** How many pieces have been looked over; null while nothing is being looked at. */
  const [lit, light] = useState<number | null>(null)
  /** When one had her looked over oneself. */
  const [looked, setLooked] = useState(0)
  const { frozen, problems } = health
  const look = () => run('look', async () => {
    light(0)
    const asked = checkHealth()
    asked.catch(() => undefined)
    if (!isReducedMotion()) for (let piece = 1; piece < PIECES; piece++) { await wait(STEP); light(piece) }
    try { accept(await asked); setLooked(Date.now()) } finally { light(null) }
  })
  const title = frozen ? '已暂停' : problems.length === 0 ? '运行正常' : problems.length === 1 ? '有 1 项异常' : `有${howMany(problems.length, '项')}异常`
  const checked = Date.now() - looked < A_WHILE ? '刚刚检查' : checkedSays(health.checked)
  const under = lit !== null ? '检查中' : frozen ? healthSays(health).replace(/^已暂停，/, '') : [nowSays(null, health), checked].filter(Boolean).join('，')
  return <div className="spot" data-id="health">
    <div className="ctl" data-wide="">
      <div className="health" data-frozen={frozen ? '' : undefined}>
        <div className="health-dial">
          <svg viewBox="0 0 96 96" aria-hidden="true">{Array.from({ length: PIECES }, (_, i) => <path key={i} d={pieceOf(i)} data-s={i < problems.length ? 'warn' : 'ok'} data-out={lit !== null && i >= lit ? '' : undefined}/>)}</svg>
          <BeadFace size={58} busy={doing === 'look'}/>
        </div>
        <div className="health-says"><b>{title}</b><Turning text={under || '刚刚检查'} live={lit !== null}/></div>
        <GlassButton busy={doing === 'look'} onClick={() => void look()}>立即检查</GlassButton>
      </div>
    </div>
    {problems.length > 0 && <ul className="troubles">{problems.map((problem) => <Trouble key={problem.key} problem={problem}/>)}</ul>}
  </div>
}

/** What is wrong, since when, and what one can do about it. */
function Trouble({ problem }: { problem: HealthProblem }) {
  const arrived = useRef(false)
  const says = [human(problem.detail), human(problem.todo)].map((line) => line.replace(/。$/, '')).filter(Boolean)
  return <li ref={(node) => { if (isDomElement(node) && !arrived.current) { arrived.current = true; enter(node, { from: 'above', distance: 10, scale: 1 }) } }}>
    <span className="state" data-s={problem.level === 'error' ? 'bad' : 'warn'}>{human(problem.title) || '运行异常'}</span>
    <p>{says.join('。') || '请稍后重新检查'}。</p>
    <small title={sayWhen(problem.since)}>{sayAgo(problem.since)}开始</small>
  </li>
}
