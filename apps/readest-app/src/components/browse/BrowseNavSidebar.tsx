'use client';

import clsx from 'clsx';
import React from 'react';
import type { IconType } from 'react-icons';
import { LuLibrary } from 'react-icons/lu';
import { PiBooks, PiHouse } from 'react-icons/pi';

import { useTranslation } from '@/hooks/useTranslation';

export type BrowseNavSection = 'home' | 'library' | 'catalog';

export interface BrowseNavItemDef {
  id: BrowseNavSection;
  labelKey: 'Home' | 'Library' | 'Online Library';
  href: string;
  Icon: IconType;
}

export const BROWSE_NAV_ITEMS: readonly BrowseNavItemDef[] = [
  { id: 'home', labelKey: 'Home', href: '/', Icon: PiHouse },
  { id: 'library', labelKey: 'Library', href: '/library', Icon: PiBooks },
  {
    id: 'catalog',
    labelKey: 'Online Library',
    href: '/catalog?protocol=bookroom',
    Icon: LuLibrary,
  },
] as const;

export function resolveActiveBrowseNav(pathname: string | null | undefined): BrowseNavSection {
  if (!pathname) return 'home';
  if (pathname === '/library' || pathname.startsWith('/library/')) return 'library';
  if (pathname === '/catalog' || pathname.startsWith('/catalog/')) return 'catalog';
  return 'home';
}

export interface BrowseNavSidebarProps {
  activeRoute: BrowseNavSection;
  onNavigate: (href: string) => void;
  className?: string;
}

/**
 * Slim desktop-only navigation rail (`lg:` and up) shared across Home (`/`),
 * Library (`/library`), and Online Library (`/catalog?protocol=bookroom`).
 * Hidden on mobile/tablet where the three-bar SettingsMenu carries the exact same 3 links.
 */
export const BrowseNavSidebar: React.FC<BrowseNavSidebarProps> = ({
  activeRoute,
  onNavigate,
  className,
}) => {
  const _ = useTranslation();

  return (
    <aside
      aria-label={_('Navigation')}
      data-testid='desktop-nav-sidebar'
      className={clsx(
        'border-base-300/70 bg-base-100/70 hidden w-44 shrink-0 flex-col gap-1 border-r px-2.5 py-3 lg:flex',
        className,
      )}
    >
      <nav aria-label={_('Navigation')} className='flex flex-col gap-1'>
        {BROWSE_NAV_ITEMS.map(({ id, labelKey, href, Icon }) => {
          const isActive = activeRoute === id;
          const label = _(labelKey);
          return (
            <button
              key={id}
              type='button'
              aria-current={isActive ? 'page' : undefined}
              data-nav-id={id}
              data-active={isActive ? 'true' : 'false'}
              onClick={() => onNavigate(href)}
              className={clsx(
                'flex h-10 min-h-10 w-full items-center gap-2.5 rounded-xl px-3 text-start text-sm transition-colors duration-150',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50',
                isActive
                  ? 'bg-primary/12 text-primary font-semibold'
                  : 'text-base-content/80 hover:bg-base-200/80 hover:text-base-content font-medium',
              )}
            >
              <Icon
                aria-hidden='true'
                className={clsx(
                  'h-4 w-4 shrink-0',
                  isActive ? 'text-primary' : 'text-base-content/65',
                )}
              />
              <span className='min-w-0 truncate'>{label}</span>
            </button>
          );
        })}
      </nav>
    </aside>
  );
};

export default BrowseNavSidebar;
