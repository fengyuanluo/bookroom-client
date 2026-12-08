'use client';

import clsx from 'clsx';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { computeBalancedRows, type BalancedRowPlan } from './balancedRows';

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
 * Uses `min-w-0 shrink` so compact fallback rows inside ChipGroup gracefully truncate without
 * horizontal overflow.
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
        'inline-flex h-8 min-h-8 min-w-0 max-w-[calc(50%-0.375rem)] shrink items-center gap-1.5',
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
  'data-testid'?: string;
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function buildItemsSignature(items: readonly React.ReactNode[]): string {
  return items
    .map((child, idx) => {
      if (React.isValidElement(child)) {
        const props = child.props as Record<string, unknown> | undefined;
        const label =
          typeof props?.['label'] === 'string'
            ? props['label']
            : typeof props?.['title'] === 'string'
              ? props['title']
              : '';
        const count = props?.['count'] != null ? String(props['count']) : '';
        return `${String(child.key ?? idx)}:${label}:${count}`;
      }
      return String(idx);
    })
    .join('|');
}

/**
 * Responsive balanced bubble container.
 * Measures actual chip widths and container width via ResizeObserver and computes balanced rows
 * via `computeBalancedRows`, guaranteeing that whenever >= 2 chips exist, NO row (including the
 * final row) ever collapses to a solitary orphan chip, without stretching chips across full width.
 */
export const ChipGroup: React.FC<ChipGroupProps> = ({
  children,
  className,
  'aria-label': ariaLabel,
  role,
  'data-testid': dataTestId,
}) => {
  const items = useMemo(() => React.Children.toArray(children), [children]);
  const signature = useMemo(() => buildItemsSignature(items), [items]);
  const containerRef = useRef<HTMLDivElement>(null);
  const measuredKeyRef = useRef<string>('');
  const [measureNonce, setMeasureNonce] = useState(0);
  const [plan, setPlan] = useState<BalancedRowPlan | null>(null);

  // Reset layout plan whenever children change so fresh natural widths are measured synchronously.
  useIsomorphicLayoutEffect(() => {
    measuredKeyRef.current = '';
    setPlan(null);
  }, [signature, items.length]);

  // Re-measure on container width changes and after web fonts finish loading.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof window === 'undefined') return;

    let lastWidth = Math.round(el.clientWidth);
    const triggerRemeasure = () => {
      const nextWidth = Math.round(el.clientWidth);
      if (nextWidth > 0 && Math.abs(nextWidth - lastWidth) > 1) {
        lastWidth = nextWidth;
        measuredKeyRef.current = '';
        setPlan(null);
        setMeasureNonce((n) => n + 1);
      }
    };

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(triggerRemeasure);
      ro.observe(el);
    } else {
      window.addEventListener('resize', triggerRemeasure);
    }

    let cancelled = false;
    const fonts = document.fonts;
    if (fonts && fonts.status !== 'loaded' && typeof fonts.ready?.then === 'function') {
      void fonts.ready.then(() => {
        if (cancelled) return;
        measuredKeyRef.current = '';
        setPlan(null);
        setMeasureNonce((n) => n + 1);
      });
    }

    return () => {
      cancelled = true;
      ro?.disconnect();
      window.removeEventListener('resize', triggerRemeasure);
    };
  }, []);

  // Synchronous measure -> compute balanced rows -> commit before paint.
  useIsomorphicLayoutEffect(() => {
    if (plan !== null || items.length < 2) return;
    const container = containerRef.current;
    if (!container) return;

    const containerWidth = container.clientWidth;
    if (containerWidth <= 0) return;

    const measureKey = `${Math.round(containerWidth)}:${items.length}:${signature}:${measureNonce}`;
    if (measuredKeyRef.current === measureKey) return;

    const childEls = Array.from(container.children) as HTMLElement[];
    if (childEls.length !== items.length) return;

    const widths = childEls.map((child) => child.getBoundingClientRect().width);
    if (widths.every((w) => w <= 0)) return;

    const style = window.getComputedStyle(container);
    const parsedGap = Number.parseFloat(style.columnGap || style.gap || '');
    const gap = Number.isFinite(parsedGap) ? parsedGap : containerWidth >= 640 ? 8 : 6;

    measuredKeyRef.current = measureKey;
    setPlan(computeBalancedRows(widths, containerWidth, gap));
  }, [plan, items.length, signature, measureNonce]);

  const useBalancedRows =
    plan !== null &&
    plan.rows.length > 0 &&
    plan.rows.reduce((sum, row) => sum + row.length, 0) === items.length;

  return (
    <div
      ref={containerRef}
      role={role}
      aria-label={ariaLabel}
      data-testid={dataTestId}
      data-chip-group='true'
      className={clsx(
        useBalancedRows
          ? 'flex w-full min-w-0 max-w-full flex-col gap-1.5 sm:gap-2'
          : 'flex w-full min-w-0 max-w-full flex-wrap items-center gap-1.5 sm:gap-2',
        className,
      )}
    >
      {useBalancedRows
        ? plan.rows.map((rowIndices, rowIdx) => {
            const isCompact = Boolean(plan.compactRows[rowIdx]);
            return (
              <div
                key={`row-${rowIdx}-${rowIndices[0]}`}
                data-chip-row={rowIdx}
                data-compact-row={isCompact ? 'true' : 'false'}
                className={clsx(
                  'flex w-full min-w-0 max-w-full flex-nowrap items-center gap-1.5 sm:gap-2',
                  isCompact && 'overflow-hidden',
                )}
              >
                {rowIndices.map((itemIdx) => items[itemIdx])}
              </div>
            );
          })
        : items}
    </div>
  );
};

export default ChipGroup;
