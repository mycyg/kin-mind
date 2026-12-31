/* Whether this computer says something when she writes while one is elsewhere. */
import { useState } from 'react'
import { DESKTOP_NOTIFY_MUTE_KEY, isDesktopNotifyMuted } from '../../../../Settings.js'
import { pushToast } from '../../../store.js'
import { Toggle } from '../kit.js'

export function Notices() {
  const supported = typeof Notification !== 'undefined'
  const [allowed, setAllowed] = useState(supported ? Notification.permission : 'denied')
  const [muted, setMuted] = useState(isDesktopNotifyMuted)
  if (!supported) return null
  const change = async (on: boolean) => {
    const answer = on && allowed === 'default' ? await Notification.requestPermission() : allowed
    setAllowed(answer)
    if (on && answer !== 'granted') return
    try {
      localStorage.setItem(DESKTOP_NOTIFY_MUTE_KEY, on ? '0' : '1')
      setMuted(!on)
    } catch {
      pushToast({ message: '保存失败，请重试', tone: 'bad' })
    }
  }
  return <Toggle id="notify" label="桌面通知" value={allowed === 'granted' && !muted} disabled={allowed === 'denied'} change={(on) => void change(on)}
    hint={allowed === 'denied' ? '请在浏览器设置中允许桌面通知。' : undefined}/>
}
