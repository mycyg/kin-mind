/* A code to scan with the phone. */
import { useMemo } from 'react';
import type { RefObject } from 'react';
import { qr } from '../../qr.js';
import { GlassButton } from './Controls.js';
import { Note, Waiting } from './Quiet.js';
import { Unfold } from './Unfold.js';

export interface QrModalProps {
  readonly paneRef: RefObject<HTMLElement | null>;
  readonly sourceEl?: HTMLElement | null | undefined;
  readonly open: boolean;
  /** What the code says. Empty while it is being fetched. */
  readonly text: string;
  /** What is going on, if there is something to say: 「扫到了，在手机上点一下确认」. */
  readonly status?: string | undefined;
  readonly busy?: boolean | undefined;
  /** 「还能用 40 秒」 is not said; 「过期了，刷新二维码」 is. */
  readonly expiryNote?: string | undefined;
  readonly title?: string | undefined;
  /** What to do with the phone, in one sentence. */
  readonly hint?: string | undefined;
  readonly onClose: () => void;
  readonly onRefresh: () => void;
}

/** The quiet zone a scanner needs, in modules. */
const MARGIN = 4;

export function QrModal({ paneRef, sourceEl = null, open, text, status, busy = false, expiryNote, title = '用微信扫一扫', hint = '在手机的微信里打开「设置」，点「设备」，扫这个码。', onClose, onRefresh }: QrModalProps) {
  const code = useMemo(() => {
    if (!text) return null;
    const modules = qr(text);
    return {
      size: modules.length + MARGIN * 2,
      path: modules.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + MARGIN} ${y + MARGIN}h1v1h-1z` : ''))).join(''),
    };
  }, [text]);
  return (
    <Unfold kinRef={paneRef} open={open} sourceEl={sourceEl} label={title} width={420} onClose={onClose}>
      <h2 className="u-title">{title}</h2>
      <p className="u-sub">{hint}</p>
      <div className="qr" data-old={expiryNote ? '' : undefined}>
        {code === null ? (
          <Waiting lines={1} height={260} />
        ) : (
          <svg viewBox={`0 0 ${code.size} ${code.size}`} role="img" aria-label="二维码" shapeRendering="crispEdges">
            <path d={code.path} />
          </svg>
        )}
      </div>
      {status || expiryNote ? <Note tone={expiryNote ? 'warn' : 'info'}>{expiryNote ?? status}</Note> : null}
      <div className="u-acts">
        <GlassButton icon="refresh" busy={busy} onClick={onRefresh}>
          刷新二维码
        </GlassButton>
      </div>
    </Unfold>
  );
}
