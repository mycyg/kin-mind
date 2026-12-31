/* A folder or a file of her computer. One sees what it is called; the path itself is behind 「手动输入路径」.
   Takes the same props as the classic PathPicker, so it can stand in its place. */
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { api } from '../../api.js';
import type { CliCandidateOption, FsPickResult } from '../../api.js';
import type { PathPickerProps } from '../../PathPicker.js';
import { GlassButton, GlassIcon } from './Controls.js';
import { More, useMenu } from './Menu.js';
import type { MenuList } from './Menu.js';
import { PathBrowser } from './PathBrowser.js';
import { nameOfPath, placeOfPath } from './paths.js';
import { Note } from './Quiet.js';
import { Unfold } from './Unfold.js';

export interface PathPickerGlassProps extends PathPickerProps {
  readonly paneRef?: RefObject<HTMLElement | null> | undefined;
}

/** 「Claude Code · /opt/homebrew/bin/claude」 is called Claude Code; without a name of its own it has that of the file. */
function nameOfCandidate({ label, path }: CliCandidateOption): string {
  const name = label.split(' · ')[0]?.trim() ?? '';
  return name === '' || name.includes('/') ? nameOfPath(path) : name;
}

export function PathPickerGlass(props: PathPickerGlassProps) {
  const { value, kind, purpose = kind === 'file' ? 'binary' : 'browse-dir', inputMode = 'input', detectedOptions: found = [], inputProps, placeholder, label, disabled = false, allowClear = false, allowReveal = inputMode === 'select' } = props;
  const wish = props.buttonLabel ?? (kind === 'directory' ? '选择文件夹' : '选择文件');
  const menu = useMenu();
  const wellRef = useRef<HTMLButtonElement | null>(null);
  const noPane = useRef<HTMLElement | null>(null);
  const [writing, setWriting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [trouble, setTrouble] = useState<string>();
  const latest = useRef(props);
  latest.current = props;
  const asked = useRef(0);
  useEffect(() => () => {
    asked.current++;
  }, []);

  const auto = inputMode === 'select' ? (found.find((option) => option.isDefault) ?? found[0]) : undefined;
  const path = value || auto?.path || '';
  const known = found.find((option) => option.path === value);

  const finish = (): void => {
    setBusy(false);
    setBrowsing(false);
    latest.current.onBusyChange?.(false);
  };
  const change = (next: string): void => {
    asked.current++;
    setTrouble(undefined);
    finish();
    latest.current.onChange(next);
  };
  const choose = (result: FsPickResult): void => {
    if (!result.path || result.cancelled) return finish();
    setWriting(false);
    change(result.path);
    latest.current.onPicked?.(result);
  };
  /** The window of the computer itself, where there is one; otherwise ours. */
  const pick = async (): Promise<void> => {
    const mine = ++asked.current;
    setBusy(true);
    setTrouble(undefined);
    latest.current.onBusyChange?.(true);
    try {
      const result = await api<FsPickResult>('api/kin/fs/pick', { kind, purpose });
      if (asked.current !== mine) return;
      if (result.unsupported && result.mode === 'browse') {
        setBusy(false);
        setBrowsing(true);
      } else choose(result);
    } catch {
      if (asked.current !== mine) return;
      finish();
      setTrouble('选择失败，请重试');
    }
  };
  const reveal = async (): Promise<void> => {
    setTrouble(undefined);
    try {
      const result = await api<{ unsupported?: boolean }>('api/kin/fs/reveal', { path });
      if (result.unsupported) setTrouble('这台电脑上打不开 Finder');
    } catch {
      setTrouble('没在 Finder 里找到它');
    }
  };

  const choices: MenuList = found.length === 0 ? [] : [
    inputMode === 'select' && { value: '', label: '自动', hint: auto ? props.autoLabel ?? nameOfCandidate(auto) : props.autoEmptyLabel ?? '还没找到', run: () => change('') },
    ...found.map((option) => ({ value: option.path, label: nameOfCandidate(option), hint: placeOfPath(option.path), run: () => change(option.path) })),
    '-',
  ];
  const others: MenuList = [
    choices.length > 0 && { label: '重新选择', icon: kind === 'file' ? 'file' : 'folder', run: () => void pick() },
    { label: writing ? '取消输入' : '手动输入路径', icon: 'pencil', run: () => setWriting(!writing) },
    allowReveal && path !== '' && { label: '在 Finder 中显示', icon: 'outside', run: () => void reveal() },
    allowClear && value !== '' && { label: '清空', icon: 'close', run: () => change('') },
  ];

  const browser = (
    <Unfold kinRef={props.paneRef ?? noPane} open={browsing} sourceEl={null} label={wish} width={520} onClose={finish}>
      <PathBrowser kind={kind} purpose={purpose} onChoose={choose} />
    </Unfold>
  );
  const note = trouble === undefined ? null : <Note tone="warn">{trouble}</Note>;

  if (inputMode === 'pill' && value === '' && !writing) {
    return (
      <div className="path" data-form="pill">
        <GlassButton icon="folder" busy={busy} disabled={disabled} onClick={() => void pick()}>
          {wish}
        </GlassButton>
        {note}
        {browser}
      </div>
    );
  }
  const name = value !== '' ? (known ? nameOfCandidate(known) : nameOfPath(value)) : inputMode === 'select' ? (auto ? '自动' : props.autoEmptyLabel ?? wish) : placeholder ?? wish;
  const where = value !== '' ? placeOfPath(value) : auto ? props.autoLabel ?? `用的是 ${nameOfCandidate(auto)}` : undefined;
  return (
    <div className="path" data-form={inputMode}>
      {label === undefined ? null : <span className="path-label">{label}</span>}
      <div className="path-row">
        {writing ? (
          <input
            type="text"
            aria-label={label ?? wish}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            {...inputProps}
            className="input"
            disabled={disabled || inputProps?.disabled}
            value={value}
            autoFocus
            onChange={(event) => {
              change(event.target.value);
              inputProps?.onChange?.(event);
            }}
          />
        ) : (
          <button
            ref={wellRef}
            type="button"
            className="path-well"
            aria-label={[label, name, where].filter(Boolean).join('，')}
            aria-haspopup={choices.length > 0 ? 'menu' : undefined}
            title={path || undefined}
            disabled={disabled}
            data-empty={value === '' && !auto ? '' : undefined}
            data-busy={busy ? '' : undefined}
            onClick={(event) => {
              if (choices.length > 0) menu.open(event.currentTarget, { items: [...choices, ...others], value, title: label ?? wish });
              else void pick();
            }}
          >
            <GlassIcon name={kind === 'file' ? 'file' : 'folder'} size={17} />
            <span>
              <b>{name}</b>
              {where === undefined ? null : <small>{where}</small>}
            </span>
            <GlassIcon name={choices.length > 0 ? 'chev-down' : 'chev-right'} size={15} />
          </button>
        )}
        {choices.length > 0 && !writing ? null : <More label={label ?? wish} items={others} disabled={disabled} />}
      </div>
      {note}
      {browser}
    </div>
  );
}
