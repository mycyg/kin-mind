/** Subtle non-destructive notice when a background poll/refresh fails while live data stays on screen. */
export function StaleBanner({ error, retry, label = '暂时没刷新到最新内容' }: {
  error: string
  retry?: () => unknown
  label?: string
}) {
  return (
    <div className="kin-stale" role="status">
      <span>{label}：{error}</span>
      {retry ? <button type="button" className="kin-link" onClick={() => void retry()}>重试</button> : null}
    </div>
  )
}
