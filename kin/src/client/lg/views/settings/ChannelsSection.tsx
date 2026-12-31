/* Where one can talk to her, how she sounds, and whether this computer says so when she writes. */
import { useEffect, useState } from 'react'
import { GlassButton } from '../../ui/Controls.js'
import { getChannels, type ChannelsData } from '../lg-fetch.js'
import { Archive } from './channels/Archive.js'
import { Notices } from './channels/Notices.js'
import { Reach } from './channels/Reach.js'
import { Voices, VoiceMaking } from './channels/Voice.js'
import { Wiring } from './channels/Wiring.js'
import { More, Row, useRead, type SectionProps } from './kit.js'
import { Reading } from './work/parts.js'

/** While somebody is holding a phone to the code one looks more often. */
const SOON = 2_000, NOW_AND_THEN = 15_000
const onTheWay = (data: ChannelsData | undefined): boolean => [data?.wechat, data?.feishu].some((place) => !!place && (!!place.status.qr || place.status.state === 'connecting'))

function Channels(props: SectionProps) {
  const { depth, paneRef, onNavigate } = props
  const [pace, setPace] = useState(NOW_AND_THEN)
  const channels = useRead(getChannels, pace)
  useEffect(() => setPace(onTheWay(channels.data) ? SOON : NOW_AND_THEN), [channels.data])
  return <Reading read={channels} lines={6}>{(data) => {
    const own = { data, accept: channels.accept }
    return <>
      <Reach {...own} paneRef={paneRef}/>
      <Voices {...own}/>
      <Notices/>
      <VoiceMaking {...own} paneRef={paneRef} depth={depth}/>
      <Wiring {...own} depth={depth}/>
      <More depth={depth}><Row id="contacts" label="主动联系设置"><GlassButton onClick={() => onNavigate('almanac', { almanacTab: 'people' })}>打开人物</GlassButton></Row></More>
    </>
  }}</Reading>
}

export function ChannelsSection({ part, ...props }: SectionProps & { part: 'channels' | 'archive' }) {
  return part === 'archive' ? <Archive {...props}/> : <Channels {...props}/>
}
