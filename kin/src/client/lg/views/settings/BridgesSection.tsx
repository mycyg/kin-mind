/* The phone, and tools that belong to somebody else. */
import { getMcpBridges } from '../lg-fetch.js'
import { Phone } from './channels/Phone.js'
import { isPhone, Tools } from './channels/Tools.js'
import { useRead, type SectionProps } from './kit.js'

export function BridgesSection({ paneRef, depth }: SectionProps) {
  const bridges = useRead(getMcpBridges, 30_000)
  return <>
    <Phone bridge={bridges.data?.bridges.find(({ id }) => isPhone(id))} bridges={bridges} depth={depth}/>
    <Tools bridges={bridges} paneRef={paneRef}/>
  </>
}
