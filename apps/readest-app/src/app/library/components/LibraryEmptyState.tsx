import * as React from 'react';
import clsx from 'clsx';
import { PiBooks } from 'react-icons/pi';

import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useSettingsStore } from '@/store/settingsStore';
import { saveSysSettings } from '@/helpers/settings';
import { catalogOfRemote, getCurrentRemote, isFileSyncRemote } from '@/services/remote';
import { cloudProviderDisplayName } from '@/services/sync/cloudSyncProvider';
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
  const { envConfig, appService } = useEnv();
  const { user } = useAuth();
  const router = useAppRouter();
  const settings = useSettingsStore((state) => state.settings);
  const isMobile = appService?.isMobile ?? false;

  const currentRemote = getCurrentRemote(settings);
  const isBookRoom = currentRemote === 'bookroom';
  const isLocal = currentRemote === 'local';
  const isFileSync = isFileSyncRemote(currentRemote);
  const isOPDS = currentRemote.startsWith('opds:');
  const opdsCatalog = isOPDS ? catalogOfRemote(settings, currentRemote) : undefined;

  const remoteLabel = isBookRoom
    ? 'BookRoom'
    : isLocal
      ? _('This Device')
      : isFileSync
        ? cloudProviderDisplayName(currentRemote)
        : opdsCatalog?.name?.trim() || 'OPDS';

  const openLibrarySource = () => {
    const store = useSettingsStore.getState();
    store.setRequestedPanel('Integrations');
    store.setActiveSettingsItemId('settings.integrations.librarySource');
    store.setSettingsDialogOpen(true);
  };

  const switchToLocal = () => {
    void saveSysSettings(envConfig, 'currentRemote', 'local');
  };

  const openOPDSCatalog = () => {
    if (!opdsCatalog) return;
    const params = new URLSearchParams({ url: opdsCatalog.url, id: opdsCatalog.id });
    router.push(`/catalog?${params.toString()}`);
  };

  let heading: string;
  let description: string;

  if (isBookRoom && !user) {
    heading = _('Sign in to BookRoom');
    description = _(
      'Sign in to access your BookRoom library, or switch to This Device to read local books.',
    );
  } else if (isBookRoom) {
    heading = _('Your BookRoom shelves are empty');
    description = isMobile
      ? _('Browse the BookRoom library to add books to a shelf, or upload a book from your device.')
      : _(
          'Browse the BookRoom library to add books to a shelf, drop a book onto this window, or upload one from your computer.',
        );
  } else if (isOPDS) {
    heading = _('No books from {{remote}} yet', { remote: remoteLabel });
    description = _(
      'Books downloaded from this OPDS catalog will appear here. Open the catalog to browse and download books.',
    );
  } else if (isFileSync) {
    heading = _('No books in {{remote}} yet', { remote: remoteLabel });
    description = isMobile
      ? _('Pick a book from your device or wait for {{remote}} to finish syncing.', {
          remote: remoteLabel,
        })
      : _(
          'Drop a book anywhere on this window, pick one from your computer, or sync with {{remote}}.',
          {
            remote: remoteLabel,
          },
        );
  } else {
    heading = _('Start your library');
    description = isMobile
      ? _('Pick a book from your device to add it to your library.')
      : _('Drop a book anywhere on this window, or pick one from your computer.');
  }

  return (
    <div className='hero-content text-neutral-content text-center'>
      <div className='flex max-w-md flex-col items-center'>
        <PiBooks aria-hidden='true' className='text-base-content/60 mb-8 size-16' />
        <p className='text-base-content/65 mb-2 text-xs font-medium'>
          {_('Current Remote: {{remote}}', { remote: remoteLabel })}
        </p>
        <h1 className='text-base-content mb-4 text-balance text-3xl font-semibold leading-tight tracking-tight sm:text-4xl'>
          {heading}
        </h1>
        <p className='text-base-content/70 mb-10 text-pretty text-base leading-relaxed'>
          {description}
        </p>
        <div className='flex w-full max-w-xs flex-col gap-3'>
          {isBookRoom && !user ? (
            <>
              <button
                type='button'
                className='btn btn-primary w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
                onClick={() => navigateToLogin(router)}
              >
                {_('Sign in to BookRoom')}
              </button>
              <button
                type='button'
                className='btn btn-outline eink-bordered w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
                onClick={switchToLocal}
              >
                {_('Switch to This Device')}
              </button>
              <button
                type='button'
                className={clsx(
                  'text-base-content/75 hover:text-base-content mt-1 py-2 text-sm font-medium',
                  'underline underline-offset-4',
                  'focus-visible:text-base-content focus-visible:ring-base-content/30 rounded-md focus-visible:outline-hidden focus-visible:ring-2',
                )}
                onClick={openLibrarySource}
              >
                {_('Switch Remote')}
              </button>
            </>
          ) : isOPDS ? (
            <>
              {opdsCatalog && (
                <button
                  type='button'
                  className='btn btn-primary w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
                  onClick={openOPDSCatalog}
                >
                  {_('Browse Catalog')}
                </button>
              )}
              <button
                type='button'
                className={clsx(
                  'btn w-full rounded-lg transition-colors duration-200 active:scale-[0.99]',
                  opdsCatalog ? 'btn-outline eink-bordered' : 'btn-primary',
                )}
                onClick={openLibrarySource}
              >
                {_('Switch Remote')}
              </button>
            </>
          ) : isBookRoom && user && onBrowseServerLibrary ? (
            <>
              <button
                type='button'
                className='btn btn-primary w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
                onClick={onBrowseServerLibrary}
              >
                {_('Browse Library')}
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
              <button
                type='button'
                className={clsx(
                  'text-base-content/75 hover:text-base-content mt-1 py-2 text-sm font-medium',
                  'underline underline-offset-4',
                  'focus-visible:text-base-content focus-visible:ring-base-content/30 rounded-md focus-visible:outline-hidden focus-visible:ring-2',
                )}
                onClick={openLibrarySource}
              >
                {_('Switch Remote')}
              </button>
            </>
          ) : (
            <>
              <LibraryImportButton onImport={onImport} primary />
              <button
                type='button'
                className='btn btn-outline eink-bordered w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
                onClick={openLibrarySource}
              >
                {_('Switch Remote')}
              </button>
              {isLocal && !user && (
                <button
                  type='button'
                  className={clsx(
                    'text-base-content/75 hover:text-base-content mt-1 py-2 text-sm font-medium',
                    'underline underline-offset-4',
                    'focus-visible:text-base-content focus-visible:ring-base-content/30 rounded-md focus-visible:outline-hidden focus-visible:ring-2',
                  )}
                  onClick={() => navigateToLogin(router)}
                >
                  {_('Sign in to sync your library')}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

export default LibraryEmptyState;
