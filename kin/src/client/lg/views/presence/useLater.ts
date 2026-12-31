import { deferChange, pushToast } from '../../store.js'

export function useLater() {
  return (message: string, send: () => void, takeBack: () => void) => {
    const change = deferChange(send)
    pushToast({ id: change.requestId, undoUntil: change.undoUntil, message, action: { label: '撤销', run: () => { if (change.cancel()) takeBack() } } })
  }
}
