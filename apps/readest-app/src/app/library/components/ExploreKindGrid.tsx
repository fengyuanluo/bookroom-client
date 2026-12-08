'use client';

import clsx from 'clsx';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MdCheck, MdChevronRight, MdContentCopy, MdErrorOutline, MdRefresh } from 'react-icons/md';

import { ChipGroup } from '@/components/browse';
import { useTranslation } from '@/hooks/useTranslation';
import type { ExploreKind } from '@/services/bookroom/exploreClient';

export interface ExploreKindGridProps {
  kinds: ExploreKind[];
  selectedKindId?: string;
  values?: Record<string, string>;
  disabled?: boolean;
  busyKindId?: string | null;
  onSelectUrlKind: (kind: ExploreKind) => void;
  onRunAction?: (kind: ExploreKind, newValue?: string) => void | Promise<void>;
  /** Optional retry callback invoked from expanded error bubbles (e.g. refresh source kinds). */
  onRetry?: () => void;
  className?: string;
}

const TEXT_ACTION_DEBOUNCE_MS = 500;

export function isSectionExploreKind(kind: ExploreKind): boolean {
  if (kind.error) return false;
  return kind.type === 'section' || (kind.type === 'url' && kind.interactive === false);
}

export function isBrowsableExploreKind(kind: ExploreKind): boolean {
  return !kind.error && kind.type === 'url' && kind.interactive !== false;
}

function getKindLabel(kind: ExploreKind): string {
  return kind.displayName?.trim() || kind.title?.trim() || '';
}

function resolveKindInitialValue(kind: ExploreKind, values?: Record<string, string>): string {
  const validChars =
    kind.type === 'toggle' || kind.type === 'select'
      ? (kind.chars ?? []).filter((c): c is string => typeof c === 'string')
      : [];
  const allowsEmpty = validChars.includes('');
  const fromMap = (kind.title ? values?.[kind.title] : undefined) ?? values?.[kind.id];
  if (fromMap !== undefined) {
    if (fromMap !== '' || allowsEmpty || (kind.type !== 'toggle' && kind.type !== 'select')) {
      return fromMap;
    }
  }
  if (kind.value !== undefined) {
    if (kind.value !== '' || allowsEmpty || (kind.type !== 'toggle' && kind.type !== 'select')) {
      return kind.value;
    }
  }
  if (kind.default !== undefined) {
    if (kind.default !== '' || allowsEmpty || (kind.type !== 'toggle' && kind.type !== 'select')) {
      return kind.default;
    }
  }
  if (kind.type === 'toggle' || kind.type === 'select') {
    return validChars[0] ?? '';
  }
  return '';
}

function resolveOptionValue(externalValue: string, chars: string[]): string {
  if (externalValue !== '' || chars.includes('')) {
    return externalValue;
  }
  return chars[0] ?? '';
}

interface TextKindItemProps {
  kind: ExploreKind;
  label: string;
  externalValue: string;
  disabled?: boolean;
  onCommit: (kind: ExploreKind, newValue: string) => void;
}

const TextKindItem: React.FC<TextKindItemProps> = ({
  kind,
  label,
  externalValue,
  disabled,
  onCommit,
}) => {
  const [value, setValue] = useState(externalValue);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  useEffect(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setValue(externalValue);
  }, [kind.id, kind.title, externalValue]);

  useEffect(() => {
    if (disabled && timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [disabled]);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const handleChange = (nextVal: string) => {
    if (disabledRef.current) return;
    setValue(nextVal);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }
    const targetKind = kind;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (!disabledRef.current) {
        onCommitRef.current(targetKind, nextVal);
      }
    }, TEXT_ACTION_DEBOUNCE_MS);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabledRef.current) return;
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      onCommitRef.current(kind, value);
    }
  };

  return (
    <input
      type='text'
      value={value}
      disabled={disabled}
      onChange={(e) => handleChange(e.target.value)}
      onKeyDown={handleKeyDown}
      placeholder={label}
      aria-label={label || kind.title}
      spellCheck='false'
      className={clsx(
        'input input-bordered input-sm eink-bordered bg-base-100 text-base-content',
        'placeholder:text-base-content/45 h-8 min-h-8 w-[calc(50%-0.375rem)] max-w-[calc(50%-0.375rem)] min-w-0 shrink rounded-full px-3 text-xs sm:w-44 sm:max-w-[14rem]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
      )}
    />
  );
};

interface ToggleKindItemProps {
  kind: ExploreKind;
  label: string;
  externalValue: string;
  disabled?: boolean;
  busy?: boolean;
  onToggle: (kind: ExploreKind, nextValue: string) => void;
}

const ToggleKindItem: React.FC<ToggleKindItemProps> = ({
  kind,
  label,
  externalValue,
  disabled,
  busy,
  onToggle,
}) => {
  const chars = useMemo(
    () => (kind.chars ?? []).filter((c): c is string => typeof c === 'string'),
    [kind.chars],
  );
  const [currentChar, setCurrentChar] = useState(() => resolveOptionValue(externalValue, chars));

  useEffect(() => {
    setCurrentChar(resolveOptionValue(externalValue, chars));
  }, [kind.id, externalValue, chars]);

  const isRightChar = kind.style?.layout_justifySelf === 'right';
  const displayText = isRightChar ? `${label}${currentChar}` : `${currentChar}${label}`;

  const handleClick = () => {
    if (chars.length === 0) {
      onToggle(kind, currentChar);
      return;
    }
    const idx = chars.indexOf(currentChar);
    const nextIdx = idx < 0 ? 0 : (idx + 1) % chars.length;
    const nextChar = chars[nextIdx] ?? '';
    setCurrentChar(nextChar);
    onToggle(kind, nextChar);
  };

  return (
    <button
      type='button'
      disabled={disabled || busy}
      onClick={handleClick}
      title={displayText}
      aria-label={displayText}
      className={clsx(
        'eink-bordered border-base-300 bg-base-200/70 hover:bg-base-200 text-base-content',
        'inline-flex h-8 min-h-8 min-w-0 max-w-[calc(50%-0.375rem)] shrink items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors sm:max-w-[14rem] sm:px-3',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:opacity-55',
      )}
    >
      <span className='min-w-0 truncate'>{displayText}</span>
      {busy ? (
        <span className='loading loading-spinner loading-xs shrink-0' aria-hidden='true' />
      ) : (
        <MdRefresh aria-hidden='true' className='text-base-content/55 h-3.5 w-3.5 shrink-0' />
      )}
    </button>
  );
};

interface SelectKindItemProps {
  kind: ExploreKind;
  label: string;
  externalValue: string;
  disabled?: boolean;
  onSelect: (kind: ExploreKind, nextValue: string) => void;
}

const SelectKindItem: React.FC<SelectKindItemProps> = ({
  kind,
  label,
  externalValue,
  disabled,
  onSelect,
}) => {
  const chars = useMemo(
    () => (kind.chars ?? []).filter((c): c is string => typeof c === 'string'),
    [kind.chars],
  );
  const [selected, setSelected] = useState(() => resolveOptionValue(externalValue, chars));

  useEffect(() => {
    setSelected(resolveOptionValue(externalValue, chars));
  }, [kind.id, externalValue, chars]);

  const options = useMemo(() => {
    if (selected === '' && !chars.includes('')) return chars;
    if (chars.includes(selected)) return chars;
    return [selected, ...chars];
  }, [chars, selected]);

  return (
    <div
      className={clsx(
        'eink-bordered border-base-300 bg-base-100 text-base-content',
        'inline-flex h-8 min-h-8 min-w-0 max-w-[calc(50%-0.375rem)] shrink items-center gap-1 rounded-full border px-2.5 text-xs sm:max-w-[14rem]',
        'focus-within:ring-2 focus-within:ring-primary/50',
      )}
    >
      {label && (
        <span className='text-base-content/60 max-w-16 shrink-0 truncate text-[11px]'>{label}</span>
      )}
      <select
        aria-label={label || kind.title}
        value={selected}
        disabled={disabled || options.length === 0}
        onChange={(e) => {
          const nextValue = e.target.value;
          setSelected(nextValue);
          onSelect(kind, nextValue);
        }}
        className='min-w-0 max-w-full cursor-pointer bg-transparent py-0.5 text-xs font-medium outline-none disabled:cursor-default disabled:opacity-55'
      >
        {options.map((opt) => (
          <option key={opt} value={opt}>
            {opt}
          </option>
        ))}
      </select>
    </div>
  );
};

interface ExploreKindGroup {
  key: string;
  section?: ExploreKind;
  items: ExploreKind[];
}

/**
 * Renders Legado `exploreUrl` kinds as responsive balanced bubble chips grouped by non-clickable
 * gray section headers. Uses `ChipGroup` so every row (including the final row) has >= 2 bubbles
 * whenever a group has >= 2 items, across mobile and desktop viewports, without stretching width.
 */
const ExploreKindGrid: React.FC<ExploreKindGridProps> = ({
  kinds,
  selectedKindId,
  values,
  disabled = false,
  busyKindId = null,
  onSelectUrlKind,
  onRunAction,
  onRetry,
  className,
}) => {
  const _ = useTranslation();
  const [expandedErrorId, setExpandedErrorId] = useState<string | null>(null);
  const [copiedErrorId, setCopiedErrorId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setExpandedErrorId((prev) => (prev && kinds.some((k) => k.id === prev) ? prev : null));
  }, [kinds]);

  const groups = useMemo<ExploreKindGroup[]>(() => {
    if (!kinds.length) return [];
    const out: ExploreKindGroup[] = [];
    let current: ExploreKindGroup | null = null;

    kinds.forEach((kind, idx) => {
      if (isSectionExploreKind(kind)) {
        current = { key: `sec-${kind.id}-${idx}`, section: kind, items: [] };
        out.push(current);
        return;
      }
      if (!current) {
        current = { key: `grp-top-${idx}`, items: [] };
        out.push(current);
      }
      current.items.push(kind);
    });
    return out;
  }, [kinds]);

  const handleCopyError = async (kindId: string, text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedErrorId(kindId);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedErrorId(null), 1500);
    } catch {
      // Clipboard API may be unavailable in restricted contexts; ignore silently.
    }
  };

  if (groups.length === 0) return null;

  return (
    <div className={clsx('flex w-full min-w-0 flex-col gap-2.5', className)}>
      {groups.map((group) => {
        const expandedErrorKind =
          group.items.find((kind) => kind.id === expandedErrorId && Boolean(kind.error)) ?? null;

        return (
          <div key={group.key} className='flex min-w-0 flex-col gap-1.5'>
            {group.section && (
              <h4 className='text-base-content/55 border-base-300/60 flex min-w-0 items-center gap-1.5 border-b pb-1 text-[11px] font-semibold tracking-wide'>
                <span className='truncate'>{getKindLabel(group.section)}</span>
              </h4>
            )}

            {group.items.length > 0 && (
              <ChipGroup
                role='group'
                aria-label={group.section ? getKindLabel(group.section) : undefined}
              >
                {group.items.map((kind, itemIdx) => {
                  const label = getKindLabel(kind);
                  const resolvedValue = resolveKindInitialValue(kind, values);
                  const isBusy = busyKindId === kind.id;
                  const itemKey = `${kind.id}-${itemIdx}`;

                  if (kind.error) {
                    const isExpanded = expandedErrorId === kind.id;
                    return (
                      <button
                        key={itemKey}
                        type='button'
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedErrorId(isExpanded ? null : kind.id)}
                        title={label || _('Error')}
                        className={clsx(
                          'eink-bordered border-error/50 bg-error/10 text-error hover:bg-error/15',
                          'inline-flex h-8 min-h-8 min-w-0 max-w-[calc(50%-0.375rem)] shrink items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors sm:max-w-[14rem] sm:px-3',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-error/50',
                        )}
                      >
                        <MdErrorOutline aria-hidden='true' className='h-3.5 w-3.5 shrink-0' />
                        <span className='min-w-0 truncate'>{label || _('Error')}</span>
                      </button>
                    );
                  }

                  if (kind.type === 'text') {
                    return (
                      <TextKindItem
                        key={itemKey}
                        kind={kind}
                        label={label}
                        externalValue={resolvedValue}
                        disabled={disabled}
                        onCommit={(k, val) => {
                          void onRunAction?.(k, val);
                        }}
                      />
                    );
                  }

                  if (kind.type === 'toggle') {
                    return (
                      <ToggleKindItem
                        key={itemKey}
                        kind={kind}
                        label={label}
                        externalValue={resolvedValue}
                        disabled={disabled}
                        busy={isBusy}
                        onToggle={(k, val) => {
                          void onRunAction?.(k, val);
                        }}
                      />
                    );
                  }

                  if (kind.type === 'select') {
                    return (
                      <SelectKindItem
                        key={itemKey}
                        kind={kind}
                        label={label}
                        externalValue={resolvedValue}
                        disabled={disabled}
                        onSelect={(k, val) => {
                          void onRunAction?.(k, val);
                        }}
                      />
                    );
                  }

                  if (kind.type === 'button') {
                    return (
                      <button
                        key={itemKey}
                        type='button'
                        disabled={disabled || isBusy}
                        onClick={() => {
                          void onRunAction?.(kind);
                        }}
                        title={label}
                        className={clsx(
                          'eink-bordered border-base-300 bg-base-200/70 hover:bg-base-200 text-base-content',
                          'inline-flex h-8 min-h-8 min-w-0 max-w-[calc(50%-0.375rem)] shrink items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition-colors sm:max-w-[14rem] sm:px-3',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:opacity-55',
                        )}
                      >
                        <span className='min-w-0 truncate'>{label}</span>
                        {isBusy ? (
                          <span
                            className='loading loading-spinner loading-xs shrink-0'
                            aria-hidden='true'
                          />
                        ) : (
                          <MdChevronRight
                            aria-hidden='true'
                            className='text-base-content/50 h-3.5 w-3.5 shrink-0 rtl:rotate-180'
                          />
                        )}
                      </button>
                    );
                  }

                  // Default: clickable URL bubble
                  const isSelected = selectedKindId === kind.id;
                  return (
                    <button
                      key={itemKey}
                      type='button'
                      disabled={disabled}
                      aria-pressed={isSelected}
                      onClick={() => onSelectUrlKind(kind)}
                      title={label}
                      className={clsx(
                        'inline-flex h-8 min-h-8 min-w-0 max-w-[calc(50%-0.375rem)] shrink items-center justify-center rounded-full border px-2.5 text-xs font-medium transition-colors sm:max-w-[14rem] sm:px-3 sm:text-[13px]',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:opacity-55',
                        isSelected
                          ? 'border-primary not-eink:bg-primary not-eink:text-primary-content eink-contrast font-semibold shadow-xs'
                          : 'eink-bordered border-base-300 bg-base-100 hover:bg-base-200/85 text-base-content',
                      )}
                    >
                      <span className='min-w-0 truncate'>{label}</span>
                    </button>
                  );
                })}
              </ChipGroup>
            )}

            {expandedErrorKind && expandedErrorKind.error && (
              <div
                role='region'
                aria-label={_('Error Details')}
                className='eink-bordered border-error/40 bg-error/5 text-base-content rounded-xl border p-3 text-xs'
              >
                <div className='mb-1.5 flex flex-wrap items-center justify-between gap-2'>
                  <span className='text-error font-semibold'>
                    {getKindLabel(expandedErrorKind) || _('Error Details')}
                  </span>
                  <div className='flex items-center gap-1.5'>
                    {onRetry && (
                      <button
                        type='button'
                        onClick={onRetry}
                        className='btn btn-outline btn-xs eink-bordered h-7 min-h-7 gap-1 rounded-lg px-2 text-xs'
                      >
                        <MdRefresh aria-hidden='true' className='h-3.5 w-3.5' />
                        <span>{_('Retry')}</span>
                      </button>
                    )}
                    <button
                      type='button'
                      onClick={() =>
                        void handleCopyError(expandedErrorKind.id, expandedErrorKind.error!)
                      }
                      className='btn btn-ghost btn-xs eink-bordered h-7 min-h-7 gap-1 rounded-lg px-2 text-xs'
                    >
                      {copiedErrorId === expandedErrorKind.id ? (
                        <>
                          <MdCheck aria-hidden='true' className='h-3.5 w-3.5' />
                          <span>{_('Copied')}</span>
                        </>
                      ) : (
                        <>
                          <MdContentCopy aria-hidden='true' className='h-3.5 w-3.5' />
                          <span>{_('Copy')}</span>
                        </>
                      )}
                    </button>
                    <button
                      type='button'
                      onClick={() => setExpandedErrorId(null)}
                      className='btn btn-ghost btn-xs eink-bordered h-7 min-h-7 rounded-lg px-2 text-xs'
                    >
                      {_('Close')}
                    </button>
                  </div>
                </div>
                <pre className='bg-base-100 border-base-300/80 max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-lg border p-2 font-mono text-[11px] select-text'>
                  {expandedErrorKind.error}
                </pre>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

export default ExploreKindGrid;
