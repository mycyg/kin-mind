/* Folders and files of her computer, for a host that has no window of its own to choose them in. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';
import type { FsListData, FsPickResult, FsPurpose } from '../../api.js';
import { GlassButton, GlassIcon, IconButton } from './Controls.js';
import { nameOfPath } from './paths.js';
import { Again, Empty, Waiting } from './Quiet.js';

export interface PathBrowserProps {
  readonly kind: 'directory' | 'file';
  readonly purpose: FsPurpose;
  readonly onChoose: (result: FsPickResult) => void;
}

const HasCode = () => <GlassIcon name="branch" size={14} title="里面有代码" className="path-code" />;

export function PathBrowser({ kind, purpose, onChoose }: PathBrowserProps) {
  const [data, setData] = useState<FsListData>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null | undefined>(null);
  const latest = useRef(0);
  // a list tells it of its children only, so it is remembered for the way back
  const withCode = useRef(new Set<string>());

  const open = useCallback(
    async (path?: string): Promise<void> => {
      const asked = ++latest.current;
      setBusy(true);
      try {
        const next = await api<FsListData>('api/kin/fs/list?' + new URLSearchParams({ kind, purpose, ...(path ? { path } : {}) }));
        if (latest.current !== asked) return;
        for (const item of [...next.shortcuts, ...next.entries]) if (item.isGit) withCode.current.add(item.path);
        setData(next);
        setFailed(null);
      } catch {
        if (latest.current === asked) setFailed(path);
      } finally {
        if (latest.current === asked) setBusy(false);
      }
    },
    [kind, purpose],
  );
  useEffect(() => {
    void open();
    return () => {
      latest.current++;
    };
  }, [open]);

  const folder = kind === 'directory';
  const isGit = data !== undefined && withCode.current.has(data.current);
  // the whole home folder is more than anybody means to give away
  const tooMuch = data !== undefined && data.current === data.home && !data.shortcuts.some((item) => item.path === data.home);
  const often = data?.shortcuts.filter((item) => item.path !== data.current) ?? [];
  return (
    <div className="path-browser" aria-busy={busy}>
      <h2 className="u-title">{folder ? '选择文件夹' : '选择文件'}</h2>
      {failed === null ? null : <Again text={failed === undefined ? undefined : '没打开这一个，再试一次'} onClick={() => void open(failed)} />}
      {data === undefined ? (
        failed === null ? <Waiting lines={4} height={34} /> : null
      ) : (
        <>
          {often.length > 0 ? (
            <nav className="path-often" aria-label="常用的">
              {often.map((item) => (
                <button type="button" className="chip" key={item.path} onClick={() => void open(item.path)}>
                  <GlassIcon name="folder" size={14} />
                  {item.label}
                </button>
              ))}
            </nav>
          ) : null}
          <div className="path-here">
            <IconButton name="chev-left" label="上一层" disabled={!data.parent} onClick={() => void open(data.parent ?? undefined)} />
            <b>{data.current === data.home ? '个人文件夹' : nameOfPath(data.current)}</b>
            {isGit ? <HasCode /> : null}
          </div>
          {data.entries.length === 0 ? (
            <Empty text={folder ? '里面没有别的文件夹了' : '这里没有能用的文件'} />
          ) : (
            <ul className="path-list" key={data.current}>
              {data.entries.map((item) => (
                <li key={item.path}>
                  <button type="button" onClick={() => (item.kind === 'directory' ? void open(item.path) : onChoose({ mode: 'browse', path: item.path }))}>
                    <GlassIcon name={item.kind === 'directory' ? 'folder' : 'file'} size={17} />
                    <span>{item.name}</span>
                    {item.isGit ? <HasCode /> : null}
                    {item.kind === 'directory' ? <GlassIcon name="chev-right" size={15} /> : null}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {folder ? (
            <div className="u-acts">
              {tooMuch ? <span className="quiet">再往里选一个</span> : (
                <GlassButton tone="solid" disabled={busy} onClick={() => onChoose({ mode: 'browse', path: data.current, isGitRepo: isGit })}>
                  选择
                </GlassButton>
              )}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
