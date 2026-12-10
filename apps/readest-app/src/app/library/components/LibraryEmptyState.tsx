import * as React from 'react';
import { PiBooks } from 'react-icons/pi';

import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useAppRouter } from '@/hooks/useAppRouter';
import { navigateToLogin } from '@/utils/nav';
import LibraryImportButton from './LibraryImportButton';

interface LibraryEmptyStateProps {
  onImport: (anchor: HTMLElement) => void;
  onBrowseServerLibrary?: () => void;
}

const LibraryEmptyState: React.FC<LibraryEmptyStateProps> = ({
  onImport,
  onBrowseServerLibrary,
}) => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const { user } = useAuth();
  const router = useAppRouter();
  const isMobile = appService?.isMobile ?? false;

  const openDiscover = () => {
    if (onBrowseServerLibrary) {
      onBrowseServerLibrary();
      return;
    }
    router.push('/discover');
  };

  const heading = user ? _('Your BookRoom shelves are empty') : _('Sign in to BookRoom');
  const description = user
    ? isMobile
      ? _('Explore BookRoom library and sources to add books, or import one from your device.')
      : _(
          'Explore BookRoom library and sources to add books, drop a book onto this window, or upload one from your computer.',
        )
    : isMobile
      ? _('Sign in to sync your BookRoom library, or import a book from your device.')
      : _('Sign in to sync your BookRoom library, drop a book onto this window, or import one.');

  return (
    <div className='hero-content text-neutral-content text-center'>
      <div className='flex max-w-md flex-col items-center'>
        <PiBooks aria-hidden='true' className='text-base-content/60 mb-8 size-16' />
        <h1 className='text-base-content mb-4 text-balance text-3xl font-semibold leading-tight tracking-tight sm:text-4xl'>
          {heading}
        </h1>
        <p className='text-base-content/70 mb-10 text-pretty text-base leading-relaxed'>
          {description}
        </p>
        <div className='flex w-full max-w-xs flex-col gap-3'>
          {user ? (
            <>
              <button
                type='button'
                className='btn btn-primary w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
                onClick={openDiscover}
              >
                {_('Discover Library')}
              </button>
              <button
                type='button'
                aria-label={_('Import Books')}
                aria-haspopup='menu'
                className='btn btn-outline eink-bordered w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
                onClick={(event) => onImport(event.currentTarget)}
              >
                {_('Import Books')}
              </button>
            </>
          ) : (
            <>
              <button
                type='button'
                className='btn btn-primary w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
                onClick={() => navigateToLogin(router)}
              >
                {_('Sign in to BookRoom')}
              </button>
              <LibraryImportButton onImport={onImport} />
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default LibraryEmptyState;
