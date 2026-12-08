'use client';

import clsx from 'clsx';
import { useEffect, useId, useRef, useState } from 'react';
import { MdArrowDownward, MdArrowUpward, MdCheck, MdExpandMore, MdSort } from 'react-icons/md';

import { useTranslation } from '@/hooks/useTranslation';

export interface SortMenuOption<T extends string = string> {
  id: T;
  label: string;
  /** Default direction applied when switching to this criterion from another one. */
  defaultAscending?: boolean;
  /** If true, hides asc/desc toggle for this option (e.g. upstream default order). */
  disableDirection?: boolean;
}

export interface SortMenuProps<T extends string = string> {
  options: ReadonlyArray<SortMenuOption<T>>;
  value: T;
  ascending: boolean;
  onChange: (id: T, ascending: boolean) => void;
  ariaLabel?: string;
  className?: string;
  buttonClassName?: string;
}

/**
 * Compact single-button Sort dropdown menu.
 * Replaces flat button walls and stacked `<select>` controls with one clean entry point.
 */
export function SortMenu<T extends string = string>({
  options,
  value,
  ascending,
  onChange,
  ariaLabel,
  className,
  buttonClassName,
}: SortMenuProps<T>) {
  const _ = useTranslation();
  const menuId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const activeOption = options.find((opt) => opt.id === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !containerRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  const handleSelectOption = (option: SortMenuOption<T>) => {
    if (option.id === value) {
      if (!option.disableDirection) {
        onChange(option.id, !ascending);
      }
    } else {
      onChange(option.id, option.defaultAscending ?? false);
    }
    setOpen(false);
  };

  const handleSetDirection = (nextAscending: boolean) => {
    if (!activeOption || activeOption.disableDirection) return;
    onChange(activeOption.id, nextAscending);
    setOpen(false);
  };

  return (
    <div ref={containerRef} className={clsx('relative inline-flex shrink-0', className)}>
      <button
        type='button'
        aria-haspopup='menu'
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={ariaLabel ?? _('Sort by')}
        onClick={() => setOpen((prev) => !prev)}
        className={clsx(
          'eink-bordered border-base-300 bg-base-100 hover:bg-base-200/80 text-base-content',
          'inline-flex h-8 min-h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors sm:px-3',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
          buttonClassName,
        )}
      >
        <MdSort aria-hidden='true' className='text-base-content/70 h-4 w-4 shrink-0' />
        <span className='max-w-28 truncate'>{activeOption?.label ?? _('Sort')}</span>
        {activeOption && !activeOption.disableDirection && (
          <span aria-hidden='true' className='text-base-content/70 shrink-0 text-[11px]'>
            {ascending ? '↑' : '↓'}
          </span>
        )}
        <MdExpandMore
          aria-hidden='true'
          className={clsx(
            'text-base-content/55 h-3.5 w-3.5 shrink-0 transition-transform duration-150',
            open && 'rotate-180',
          )}
        />
      </button>

      {open && (
        <div
          id={menuId}
          role='menu'
          aria-label={ariaLabel ?? _('Sort by')}
          className={clsx(
            'eink-bordered border-base-300 bg-base-100 text-base-content',
            'absolute end-0 top-full z-40 mt-1.5 min-w-44 max-w-[calc(100vw-2rem)] rounded-xl border p-1.5 shadow-xl',
          )}
        >
          <div className='flex flex-col gap-0.5'>
            {options.map((opt) => {
              const isSelected = opt.id === activeOption?.id;
              return (
                <button
                  key={opt.id}
                  type='button'
                  role='menuitemradio'
                  aria-checked={isSelected}
                  onClick={() => handleSelectOption(opt)}
                  className={clsx(
                    'flex min-h-8 w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-start text-xs font-medium transition-colors',
                    isSelected
                      ? 'bg-primary/12 text-primary font-semibold'
                      : 'hover:bg-base-200 text-base-content',
                  )}
                >
                  <span className='truncate'>{opt.label}</span>
                  <span className='flex shrink-0 items-center gap-1'>
                    {isSelected && !opt.disableDirection && (
                      <span aria-hidden='true' className='text-[11px]'>
                        {ascending ? '↑' : '↓'}
                      </span>
                    )}
                    {isSelected && <MdCheck aria-hidden='true' className='h-3.5 w-3.5' />}
                  </span>
                </button>
              );
            })}
          </div>

          {activeOption && !activeOption.disableDirection && (
            <>
              <hr aria-hidden='true' className='border-base-200 my-1.5' />
              <div className='grid grid-cols-2 gap-1'>
                <button
                  type='button'
                  role='menuitemradio'
                  aria-checked={ascending}
                  onClick={() => handleSetDirection(true)}
                  className={clsx(
                    'flex min-h-8 items-center justify-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors',
                    ascending
                      ? 'bg-primary/12 text-primary font-semibold'
                      : 'hover:bg-base-200 text-base-content/80',
                  )}
                >
                  <MdArrowUpward aria-hidden='true' className='h-3.5 w-3.5' />
                  <span>{_('Ascending')}</span>
                </button>
                <button
                  type='button'
                  role='menuitemradio'
                  aria-checked={!ascending}
                  onClick={() => handleSetDirection(false)}
                  className={clsx(
                    'flex min-h-8 items-center justify-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors',
                    !ascending
                      ? 'bg-primary/12 text-primary font-semibold'
                      : 'hover:bg-base-200 text-base-content/80',
                  )}
                >
                  <MdArrowDownward aria-hidden='true' className='h-3.5 w-3.5' />
                  <span>{_('Descending')}</span>
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default SortMenu;
