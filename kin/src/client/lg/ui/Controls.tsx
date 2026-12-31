/* The small parts one presses, slides and reads, in the same glass. All of them are controlled. Their look is in material.css. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, ComponentPropsWithoutRef, CSSProperties, KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from 'react';
import { ICON_PATHS } from './icons.js';
import type { IconName, IconPart } from './icons.js';
import { isDomElement } from './motion.js';
import { useLens } from './useLens.js';
import type { LensBox } from './useLens.js';

export type { IconName };

const join = (...names: readonly (string | false | undefined)[]): string => names.filter(Boolean).join(' ');

export interface GlassIconProps {
  readonly name: IconName;
  readonly size?: number | undefined;
  /** Give one only if the sign stands alone and says something nothing else says. */
  readonly title?: string | undefined;
  readonly className?: string | undefined;
}

export function GlassIcon({ name, size = 18, title, className }: GlassIconProps) {
  const parts: readonly IconPart[] = ICON_PATHS[name];
  return (
    <svg
      className={join('i', className)}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      role={title === undefined ? undefined : 'img'}
      aria-label={title}
      aria-hidden={title === undefined ? true : undefined}
      focusable="false"
    >
      {parts.map((part, index) =>
        typeof part === 'string' ? <path key={index} d={part} /> : <path key={index} d={part.d} strokeWidth={part.width} fill={part.fill ? 'currentColor' : undefined} />,
      )}
    </svg>
  );
}

export interface GlassButtonProps {
  readonly children?: ReactNode;
  /** glass: a raised key. solid: the one thing to do here. bare: only its words. */
  readonly tone?: 'glass' | 'solid' | 'bare' | undefined;
  readonly icon?: IconName | undefined;
  /** Warm words, never a red slab. */
  readonly danger?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly type?: 'button' | 'submit' | undefined;
  readonly ariaLabel?: string | undefined;
  readonly ariaExpanded?: boolean | undefined;
  readonly className?: string | undefined;
  readonly onClick?: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined;
}

export function GlassButton({ children, tone = 'glass', icon, danger = false, busy = false, disabled = false, type = 'button', ariaLabel, ariaExpanded, className, onClick }: GlassButtonProps) {
  return (
    <button
      type={type}
      className={join('btn', className)}
      disabled={disabled || busy}
      aria-label={ariaLabel}
      aria-expanded={ariaExpanded}
      aria-busy={busy ? true : undefined}
      data-solid={tone === 'solid' ? '' : undefined}
      data-bare={tone === 'bare' ? '' : undefined}
      data-danger={danger ? '' : undefined}
      data-busy={busy ? '' : undefined}
      onClick={onClick}
    >
      {icon === undefined ? null : <GlassIcon name={icon} size={17} />}
      {children}
    </button>
  );
}

export interface IconButtonProps {
  readonly name: IconName;
  /** What it does, for somebody who cannot see the sign. */
  readonly label: string;
  readonly size?: number | undefined;
  /** For a button that stays pressed. */
  readonly pressed?: boolean | undefined;
  readonly expanded?: boolean | undefined;
  /** It opens a menu. */
  readonly menu?: boolean | undefined;
  readonly danger?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
  readonly onClick?: ((event: MouseEvent<HTMLButtonElement>) => void) | undefined;
}

/** A round one with only its sign: 38 px, 44 on a phone. */
export function IconButton({ name, label, size = 18, pressed, expanded, menu = false, danger = false, busy = false, disabled = false, className, onClick }: IconButtonProps) {
  return (
    <button
      type="button"
      className={join('icon-btn', className)}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-haspopup={menu ? 'menu' : undefined}
      aria-busy={busy ? true : undefined}
      data-danger={danger ? '' : undefined}
      data-busy={busy ? '' : undefined}
      disabled={disabled || busy}
      onClick={onClick}
    >
      <GlassIcon name={name} size={size} />
    </button>
  );
}

export interface InputProps extends Omit<ComponentPropsWithoutRef<'input'>, 'onChange' | 'value' | 'children'> {
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** Its name, if no visible label belongs to it. */
  readonly label?: string | undefined;
  readonly invalid?: boolean | undefined;
}

/** One line to write in. */
export function Input({ value, onChange, label, invalid = false, className, type = 'text', ...rest }: InputProps) {
  return <input autoComplete="off" spellCheck={false} {...rest} type={type} className={join('input', className)} aria-label={label} aria-invalid={invalid ? true : undefined} value={value} onChange={(event) => onChange(event.target.value)} />;
}

export interface AreaProps extends Omit<ComponentPropsWithoutRef<'textarea'>, 'onChange' | 'value' | 'children'> {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly label?: string | undefined;
  readonly invalid?: boolean | undefined;
}

/** Several lines to write in. It grows with its words. */
export function Area({ value, onChange, label, invalid = false, className, rows = 3, style, ...rest }: AreaProps) {
  return <textarea {...rest} rows={rows} style={{ ...style, '--rows': rows } as CSSProperties} className={join('area', className)} data-grows="" aria-label={label} aria-invalid={invalid ? true : undefined} value={value} onChange={(event) => onChange(event.target.value)} />;
}

export interface SwitchProps {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly label: string;
  readonly disabled?: boolean | undefined;
  readonly id?: string | undefined;
}

/** A small well with a drop of glass in it. */
export function Switch({ checked, onChange, label, disabled = false, id }: SwitchProps) {
  return <button type="button" className="switch" role="switch" id={id} aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)} />;
}

/** What the arrows, Home and End mean in a row of choices; null for any other key. Skips what is disabled. */
function nextIndex(key: string, from: number, disabled: readonly boolean[]): number | null {
  const total = disabled.length;
  const by = key === 'ArrowRight' || key === 'ArrowDown' || key === 'Home' ? 1 : key === 'ArrowLeft' || key === 'ArrowUp' || key === 'End' ? -1 : 0;
  if (by === 0 || total === 0) return null;
  let index = key === 'Home' ? -1 : key === 'End' ? total : Math.max(0, from);
  for (let turn = 0; turn < total; turn++) {
    index = (index + by + total) % total;
    if (disabled[index] !== true) return index;
  }
  return null;
}

/** Moves the focus along with the choice; the row of buttons is what the group holds, in order. */
function focusChoice(group: HTMLElement | null, selector: string, index: number): void {
  if (isDomElement(group)) group.querySelectorAll<HTMLElement>(selector)[index]?.focus({ preventScroll: true });
}

export interface SegmentOption<T extends string> {
  readonly value: T;
  readonly label: ReactNode;
  /** For a label that is not words. */
  readonly ariaLabel?: string | undefined;
  readonly disabled?: boolean | undefined;
}

export interface SegmentedProps<T extends string> {
  readonly options: readonly SegmentOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly label: string;
  readonly className?: string | undefined;
}

/** One of a few, side by side. */
export function Segmented<T extends string>({ options, value, onChange, label, className }: SegmentedProps<T>) {
  const { groupRef, lensRef } = useLens(':scope > [aria-checked="true"]');
  const selected = options.findIndex((option) => option.value === value && !option.disabled);
  const chosen = selected < 0 ? options.findIndex((option) => !option.disabled) : selected;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = nextIndex(
      event.key,
      chosen,
      options.map((option) => option.disabled === true),
    );
    const option = index === null ? undefined : options[index];
    if (index === null || option === undefined) return;
    event.preventDefault();
    focusChoice(groupRef.current, ':scope > [role="radio"]', index);
    if (option.value !== value) onChange(option.value);
  };

  return (
    <div ref={groupRef} className={join('seg', className)} role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      <i ref={lensRef} className="seg-lens" aria-hidden="true" />
      {options.map((option, index) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          aria-label={option.ariaLabel}
          disabled={option.disabled === true}
          tabIndex={index === chosen ? 0 : -1}
          onClick={() => {
            if (option.value !== value) onChange(option.value);
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export interface TabOption<T extends string> {
  readonly value: T;
  readonly label: ReactNode;
  /** The id of the panel it shows. */
  readonly panelId?: string | undefined;
  readonly disabled?: boolean | undefined;
}

export interface TabsProps<T extends string> {
  readonly tabs: readonly TabOption<T>[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly label: string;
  readonly className?: string | undefined;
}

function underline(light: HTMLElement, box: LensBox): void {
  light.style.transform = `translateX(${box.x}px)`;
  light.style.width = `${box.width}px`;
}

/** The rooms of a page, with one light that goes along under them. */
export function Tabs<T extends string>({ tabs, value, onChange, label, className }: TabsProps<T>) {
  const { groupRef, lensRef } = useLens(':scope > [aria-selected="true"]', underline);
  const selected = tabs.findIndex((tab) => tab.value === value && !tab.disabled);
  const chosen = selected < 0 ? tabs.findIndex((tab) => !tab.disabled) : selected;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') return; // up and down scroll the page
    const index = nextIndex(
      event.key,
      chosen,
      tabs.map((tab) => tab.disabled === true),
    );
    const tab = index === null ? undefined : tabs[index];
    if (index === null || tab === undefined) return;
    event.preventDefault();
    focusChoice(groupRef.current, ':scope > [role="tab"]', index);
    if (tab.value !== value) onChange(tab.value);
  };

  return (
    <div ref={groupRef} className={join('tabs', className)} role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map((tab, index) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          aria-selected={tab.value === value}
          aria-controls={tab.panelId}
          disabled={tab.disabled === true}
          tabIndex={index === chosen ? 0 : -1}
          onClick={() => {
            if (tab.value !== value) onChange(tab.value);
          }}
        >
          {tab.label}
        </button>
      ))}
      <i ref={lensRef} className="tabs-light" aria-hidden="true" />
    </div>
  );
}

/** How many places after the point a step has: 0.05 has two. */
function decimalsOf(step: number): number {
  const [mantissa = '', exponent = '0'] = String(step).toLowerCase().split('e');
  const places = mantissa.split('.')[1]?.length ?? 0;
  return Math.min(20, Math.max(0, places - Number(exponent)));
}

/** Onto the grid of the steps and into the bounds, without the dust of floating point. */
function snap(value: number, min: number, max: number, step: number): number {
  const base = Number.isFinite(min) ? min : 0;
  const onGrid = step > 0 ? base + Math.round((value - base) / step) * step : value;
  const places = Math.max(decimalsOf(step), decimalsOf(base));
  return Math.max(min, Math.min(max, Number(onGrid.toFixed(places))));
}

export interface StepperProps {
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly label: string;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | undefined;
  readonly unit?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly lessLabel?: string | undefined;
  readonly moreLabel?: string | undefined;
}

/** A number with its own two keys. Held down they go on, faster and faster; what is typed counts once one is done with it. */
export function Stepper({ value, onChange, label, min = -Infinity, max = Infinity, step = 1, unit, disabled = false, lessLabel = '减少', moreLabel = '增加' }: StepperProps) {
  const [typed, setTyped] = useState<string | null>(null);
  const parsed = typed === null ? value : Number(typed.trim().replace(',', '.'));
  const valid = typed === null || (typed.trim() !== '' && Number.isFinite(parsed) && parsed >= min && parsed <= max);

  const give = (next: number): boolean => {
    setTyped(null);
    const snapped = snap(next, min, max, step);
    if (snapped !== value) onChange(snapped);
    return snapped !== value;
  };
  const finish = (): void => {
    if (typed === null) return;
    if (typed.trim() !== '' && Number.isFinite(parsed)) give(parsed);
    else setTyped(null);
  };
  const move = (by: 1 | -1): boolean => give((valid ? parsed : value) + by * step);

  /* held down it walks on, faster and faster; what it steps from is the value of the last render */
  const moveRef = useRef(move);
  useLayoutEffect(() => {
    moveRef.current = move;
  });
  const walking = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const stop = (): void => clearTimeout(walking.current);
  useEffect(() => stop, []);
  const key = (by: 1 | -1, name: IconName, words: string, end: boolean) => (
    <button
      type="button"
      aria-label={words}
      tabIndex={-1}
      disabled={disabled || end}
      onPointerDown={(event: PointerEvent<HTMLButtonElement>) => {
        if (event.button !== 0) return;
        stop();
        let pause = 380;
        const again = (): void => {
          if (!moveRef.current(by)) return; // at its end the key is disabled and never hears that it was let go
          pause = Math.max(45, pause * 0.72);
          walking.current = setTimeout(again, pause);
        };
        moveRef.current(by);
        walking.current = setTimeout(again, pause);
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onContextMenu={(event) => event.preventDefault()}
      onClick={(event) => {
        if (event.detail === 0) moveRef.current(by); // a click without a pointer: a screen reader, or a script
      }}
    >
      <GlassIcon name={name} size={15} />
    </button>
  );

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent?.isComposing) return;
    if (event.key === 'ArrowUp') move(1);
    else if (event.key === 'ArrowDown') move(-1);
    else if (event.key === 'Enter') finish();
    else if (event.key === 'Escape' && typed !== null) setTyped(null);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div className="stepper" role="group" aria-label={label}>
      {key(-1, 'minus', lessLabel, value <= min)}
      <span className="stepper-value">
        <input
          type="text"
          inputMode="decimal"
          role="spinbutton"
          aria-label={label}
          aria-valuenow={value}
          aria-valuemin={Number.isFinite(min) ? min : undefined}
          aria-valuemax={Number.isFinite(max) ? max : undefined}
          aria-valuetext={unit === undefined ? undefined : `${value} ${unit}`}
          aria-invalid={valid ? undefined : true}
          autoComplete="off"
          disabled={disabled}
          data-escape={typed === null ? undefined : 'own'}
          value={typed ?? String(value)}
          onChange={(event: ChangeEvent<HTMLInputElement>) => setTyped(event.target.value)}
          onBlur={finish}
          onKeyDown={onKeyDown}
        />
        {unit === undefined ? null : <span className="unit">{unit}</span>}
      </span>
      {key(1, 'plus', moreLabel, value >= max)}
    </div>
  );
}

export interface SliderProps {
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly label: string;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | undefined;
  readonly disabled?: boolean | undefined;
  /** The reading beside it. false for none. */
  readonly format?: ((value: number) => string) | false | undefined;
}

/** A measure without an exact number: light along a line. */
export function Slider({ value, onChange, label, min = 0, max = 100, step = 1, disabled = false, format = String }: SliderProps) {
  const fill = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;
  const reading = format === false ? undefined : format(value);
  return (
    <span className="slider">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={label}
        aria-valuetext={reading}
        style={{ '--fill': `${fill}%` } as CSSProperties}
        onChange={(event: ChangeEvent<HTMLInputElement>) => onChange(Number(event.target.value))}
      />
      {reading === undefined ? null : <output>{reading}</output>}
    </span>
  );
}
