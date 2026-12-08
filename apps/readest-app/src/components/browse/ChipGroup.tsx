'use client';

import clsx from 'clsx';
import React from 'react';

export type ChipVariant = 'default' | 'error' | 'muted';

export interface ChipButtonProps {
  label: string;
  count?: number;
  selected?: boolean;
  disabled?: boolean;
  variant?: ChipVariant;
  title?: string;
  leadingIcon?: React.ReactNode;
  trailing?: React.ReactNode;
  onClick?: () => void;
  className?: string;
  'data-testid'?: string;
}

/**
 * Compact responsive bubble chip.
 * Mobile iron rule: `max-w-[calc(50%-0.375rem)]` guarantees >= 2 chips per row even on
 * 375px phones with long labels, while `inline-flex` packs 3-4 short chips per row naturally.
 */
export const ChipButton: React.FC<ChipButtonProps> = ({
  label,
  count,
  selected = false,
  disabled = false,
  variant = 'default',
  title,
  leadingIcon,
  trailing,
  onClick,
  className,
  'data-testid': dataTestId,
}) => {
  return (
    <button
      type='button'
      disabled={disabled}
      aria-pressed={selected}
      onClick={onClick}
      title={title ?? label}
      data-testid={dataTestId}
      className={clsx(
        'inline-flex h-8 min-h-8 max-w-[calc(50%-0.375rem)] shrink-0 items-center gap-1.5',
        'rounded-full border px-2.5 text-xs font-medium leading-none transition-colors duration-150',
        'sm:max-w-[15rem] sm:px-3 sm:text-[13px]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
        'disabled:cursor-not-allowed disabled:opacity-55',
        selected
          ? 'border-primary not-eink:bg-primary not-eink:text-primary-content eink-contrast font-semibold shadow-xs'
          : variant === 'error'
            ? 'eink-bordered border-error/50 bg-error/10 text-error hover:bg-error/15'
            : variant === 'muted'
              ? 'eink-bordered border-base-300/75 bg-base-200/45 text-base-content/55'
              : 'eink-bordered border-base-300 bg-base-100 hover:bg-base-200/85 text-base-content',
        className,
      )}
    >
      {leadingIcon && <span className='shrink-0'>{leadingIcon}</span>}
      <span className='min-w-0 truncate'>{label}</span>
      {count != null && (
        <span
          className={clsx(
            'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums leading-none',
            selected
              ? 'bg-primary-content/20 text-primary-content'
              : 'bg-base-200 text-base-content/65',
          )}
        >
          {count}
        </span>
      )}
      {trailing && <span className='shrink-0'>{trailing}</span>}
    </button>
  );
};

export interface ChipGroupProps {
  children: React.ReactNode;
  className?: string;
  'aria-label'?: string;
  role?: React.AriaRole;
}

export const ChipGroup: React.FC<ChipGroupProps> = ({
  children,
  className,
  'aria-label': ariaLabel,
  role,
}) => {
  return (
    <div
      role={role}
      aria-label={ariaLabel}
      className={clsx(
        'flex w-full min-w-0 max-w-full flex-wrap items-center gap-1.5 sm:gap-2',
        className,
      )}
    >
      {children}
    </div>
  );
};

export default ChipGroup;
