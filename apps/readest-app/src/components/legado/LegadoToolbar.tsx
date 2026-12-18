'use client';

import clsx from 'clsx';
import React from 'react';
import { MdArrowBack, MdMoreVert } from 'react-icons/md';
import Dropdown from '@/components/Dropdown';
import Menu from '@/components/Menu';
import { useTranslation } from '@/hooks/useTranslation';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useThemeStore } from '@/store/themeStore';

interface LegadoToolbarProps {
  title: string;
  /** Route to go to when history has no previous entry (deep links). */
  backHref?: string;
  /** Inline content after the title (search box, filters). */
  children?: React.ReactNode;
  /** Icon buttons shown before the overflow menu. */
  actions?: React.ReactNode;
  /** Overflow menu items (`MenuItem`s); rendered inside a `Menu` in a dropdown. */
  menu?: React.ReactNode;
  className?: string;
}

/**
 * Legado-style title bar: back, title, optional inline content, action icons and an overflow
 * menu, mirroring the Android `TitleBar` + options menu used across 阅读's management screens.
 */
const LegadoToolbar: React.FC<LegadoToolbarProps> = ({
  title,
  backHref = '/library',
  children,
  actions,
  menu,
  className,
}) => {
  const _ = useTranslation();
  const router = useAppRouter();
  const insets = useThemeStore((s) => s.safeAreaInsets);

  const goBack = () => {
    const state =
      typeof window !== 'undefined' ? (window.history.state as { idx?: number } | null) : null;
    const hasInAppHistory =
      typeof state?.idx === 'number'
        ? state.idx > 0
        : typeof document !== 'undefined' &&
          document.referrer.startsWith(window.location.origin) &&
          window.history.length > 1;
    if (hasInAppHistory) {
      router.back();
    } else {
      router.push(backHref);
    }
  };

  return (
    <header
      className={clsx(
        'border-base-200 bg-base-100 sticky top-0 z-20 border-b',
        'eink:border-base-content',
        className,
      )}
      style={{ paddingTop: insets?.top ? `${insets.top}px` : undefined }}
    >
      <div className='mx-auto flex h-12 max-w-5xl items-center gap-1 px-2'>
        <button
          type='button'
          className='btn btn-ghost btn-sm btn-circle shrink-0'
          onClick={goBack}
          aria-label={_('Back')}
          title={_('Back')}
        >
          <MdArrowBack className='h-5 w-5' />
        </button>
        <h1 className='min-w-0 shrink truncate px-1 text-base font-semibold'>{title}</h1>
        <div className='flex min-w-0 flex-1 items-center justify-end gap-1'>
          {children}
          {actions}
          {menu && (
            <Dropdown
              label={_('More')}
              className='dropdown-bottom dropdown-end'
              buttonClassName='btn btn-ghost btn-sm btn-circle'
              toggleButton={<MdMoreVert className='h-5 w-5' />}
            >
              <Menu className='dropdown-content w-60'>{menu}</Menu>
            </Dropdown>
          )}
        </div>
      </div>
    </header>
  );
};

export default LegadoToolbar;
