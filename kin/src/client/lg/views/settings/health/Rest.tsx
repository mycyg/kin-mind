/* A rest: everything she does by herself stands still for a while. One can still talk to her. */
import { useEffect, useState } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton, Stepper } from '../../../ui/Controls.js'
import { useMenu } from '../../../ui/Menu.js'
import { countdown, sayWhen } from '../../../words.js'
import { freezeHealth, useNowTick, type HealthData } from '../../lg-fetch.js'
import { useDoing } from '../work/doing.js'

const MINUTE = 60_000, HOUR = 60 * MINUTE
/** She wakes at this hour when she sleeps until the morning. */
const MORNING = 8
/** The host looks at the time once the request has arrived: a little more, or one minute is already too short. */
const ON_THE_WAY = 1_000

const morning = (): number => {
  const at = new Date()
  if (at.getHours() >= MORNING - 1) at.setDate(at.getDate() + 1)
  return at.setHours(MORNING, 0, 0, 0)
}

export function Rest({ frozen, accept, reload }: { frozen: HealthData['frozen']; accept: (next: HealthData) => void; reload: () => Promise<void> }) {
  const menu = useMenu()
  const { doing, run } = useDoing()
  const [picking, pick] = useState(false)
  const [hours, setHours] = useState(4)
  const until = frozen?.until ? Date.parse(frozen.until) : null
  const now = useNowTick(until !== null, MINUTE / 2)
  const over = until !== null && until <= now
  useEffect(() => { if (over) void reload() }, [over, reload])

  const rest = (to: number | null) => run('rest', async () => {
    accept(await freezeHealth(true, to === null ? null : new Date(to).toISOString()))
    pick(false)
    pushToast({ message: '后台已暂停', action: { label: '恢复运行', run: () => void wake() } })
  })
  const wake = () => run('rest', async () => { accept(await freezeHealth(false)); pushToast('已恢复运行') })
  const left = until !== null && !over ? countdown(until - now) : null
  return <div className="spot" data-id="freeze"><div className="ctl rest" data-rest={frozen ? '' : undefined}>
    <div className="ctl-text">
      <span>{frozen ? until === null ? '暂停中，等待手动恢复' : `暂停至${sayWhen(until)}` : '暂停后台'}</span>
      {frozen && left && <small>剩余 {left.n} {left.unit}</small>}
    </div>
    <div className="ctl-in">
      {frozen ? <GlassButton tone="solid" busy={doing === 'rest'} onClick={() => void wake()}>恢复运行</GlassButton>
        : <GlassButton icon="moon" busy={doing === 'rest'} onClick={(event) => menu.open(event.currentTarget, {
          title: '暂停时长', align: 'end', items: [
            { label: '30 分钟', run: () => void rest(Date.now() + 30 * MINUTE) }, { label: new Date(morning()).getDate() === new Date().getDate() ? '至今早 08:00' : '至明早 08:00', run: () => void rest(morning()) },
            { label: '手动恢复前', run: () => void rest(null) }, '-', { label: '自定义时长', run: () => pick(true) },
          ],
        })}>暂停后台</GlassButton>}
    </div>
    <div className="fold" data-open={picking && !frozen ? '' : undefined}><div>{picking && <div className="rest-own">
      <Stepper label="暂停时长" unit="小时" min={.5} max={168} step={.5} value={hours} onChange={setHours}/>
      <GlassButton busy={doing === 'rest'} onClick={() => void rest(Date.now() + hours * HOUR + ON_THE_WAY)}>开始暂停</GlassButton>
      <GlassButton tone="bare" onClick={() => pick(false)}>取消</GlassButton>
    </div>}</div></div>
  </div></div>
}
