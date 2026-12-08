'use client';

import clsx from 'clsx';
import React, { useCallback, useEffect, useId, useState } from 'react';
import { MdExpandMore } from 'react-icons/md';

import { useTranslation } from '@/hooks/useTranslation';

export interface ChipSectionProps {
  title: string;
  badge?: React.ReactNode;
  count?: number;
  /** Optional localStorage key for persisting collapsed state across reloads. */
  storageKey?: string;
  defaultCollapsed?: boolean;
  /** Controlled collapsed state; overrides internal state when defined. */
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  headerActions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  contentClassName?: string;
  'data-testid'?: string;
}

function readPersistedCollapsed(storageKey: string | undefined, fallback: boolean): boolean {
  if (!storageKey || typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
  } catch {
    // Ignore storage quota/privacy restrictions.
  }
  return fallback;
}

function writePersistedCollapsed(storageKey: string | undefined, collapsed: boolean): void {
  if (!storageKey || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, collapsed ? '1' : '0');
  } catch {
    // Ignore storage quota/privacy restrictions.
  }
}

export const ChipSection: React.FC<ChipSectionProps> = ({
  title,
  badge,
  count,
  storageKey,
  defaultCollapsed = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  headerActions,
  children,
  className,
  contentClassName,
  'data-testid': dataTestId,
}) => {
  const _ = useTranslation();
  const contentId = useId();
  const [internalCollapsed, setInternalCollapsed] = useState<boolean>(() =>
    readPersistedCollapsed(storageKey, defaultCollapsed),
  );

  // Sync if storageKey changes across switches (e.g., between sources).
  useEffect(() => {
    if (controlledCollapsed !== undefined) return;
    setInternalCollapsed(readPersistedCollapsed(storageKey, defaultCollapsed));
  }, [storageKey, defaultCollapsed, controlledCollapsed]);

  const isCollapsed = controlledCollapsed ?? internalCollapsed;

  const handleToggle = useCallback(() => {
    const next = !isCollapsed;
    if (controlledCollapsed === undefined) {
      setInternalCollapsed(next);
    }
    writePersistedCollapsed(storageKey, next);
    onCollapsedChange?.(next);
  }, [isCollapsed, controlledCollapsed, storageKey, onCollapsedChange]);

  return (
    <section
      aria-label={title}
      data-testid={dataTestId}
      data-collapsed={isCollapsed ? 'true' : 'false'}
      className={clsx(
        'eink-bordered border-base-300/75 bg-base-100/90 min-w-0 max-w-full rounded-2xl border shadow-2xs',
        className,
      )}
    >
      <div className='flex min-h-10 items-center justify-between gap-2 px-3 py-1.5 sm:px-4'>
        <button
          type='button'
          aria-expanded={!isCollapsed}
          aria-controls={contentId}
          onClick={handleToggle}
          className={clsx(
            'flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg text-start',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
          )}
        >
          <MdExpandMore
            aria-hidden='true'
            className={clsx(
              'text-base-content/60 h-4 w-4 shrink-0 transition-transform duration-150',
              isCollapsed ? '-rotate-90 rtl:rotate-90' : 'rotate-0',
            )}
          />
          <span className='text-base-content min-w-0 truncate text-sm font-semibold tracking-tight'>
            {title}
          </span>
          {badge && <span className='shrink-0'>{badge}</span>}
          {count != null && (
            <span className='badge badge-ghost badge-xs text-base-content/65 shrink-0 px-1.5 font-medium tabular-nums'>
              {count}
            </span>
          )}
          <span className='sr-only'>{isCollapsed ? _('Expand') : _('Collapse')}</span>
        </button>
        {headerActions && <div className='flex shrink-0 items-center gap-1'>{headerActions}</div>}
      </div>

      {!isCollapsed && (
        <div
          id={contentId}
          className={clsx(
            'min-w-0 max-w-full px-3 pt-0.5 pb-3 sm:px-4 sm:pb-3.5',
            contentClassName,
          )}
        >
          {children}
        </div>
      )}
    </section>
  );
};

export default ChipSection;
