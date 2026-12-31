/* Something that cannot be drawn takes nothing else with it: without this, one missing field in an answer would empty the whole window. */
import { Component } from 'react'
import type { ReactNode } from 'react'
import { Again } from './Quiet.js'

/** For a whole page. */
export const NOT_OPEN = '这一页没打开，再试一次'

export interface FenceProps {
  readonly children: ReactNode
  /** What stands there instead. Null leaves the place empty: for small things, where the page tells enough without them. */
  readonly says?: string | null | undefined
  /** What it is about. When this changes it is tried once more by itself. */
  readonly of?: unknown
}

export class Fence extends Component<FenceProps, { readonly broken: boolean }> {
  override state = { broken: false }

  static getDerivedStateFromError(): { readonly broken: boolean } {
    return { broken: true }
  }

  override componentDidUpdate(before: FenceProps): void {
    if (this.state.broken && before.of !== this.props.of) this.setState({ broken: false })
  }

  override render(): ReactNode {
    if (!this.state.broken) return this.props.children
    const { says = '这儿没画出来，再试一次' } = this.props
    return says === null ? null : <Again className="fence" text={says} onClick={() => this.setState({ broken: false })} />
  }
}
