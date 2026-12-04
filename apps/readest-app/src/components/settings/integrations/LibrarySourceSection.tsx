import React, { useMemo } from 'react';
import type { BookRemote } from '@/types/book';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import { saveSysSettings } from '@/helpers/settings';
import {
  bookRemote,
  catalogOfRemote,
  getCurrentRemote,
  isFileSyncRemote,
  opdsRemote,
} from '@/services/remote';
import {
  cloudProviderDisplayName,
  getActiveFileSyncBackends,
} from '@/services/sync/cloudSyncProvider';
import { eventDispatcher } from '@/utils/event';
import { BoxedList, SettingsRow, SettingsSelect } from '../primitives';

/**
 * The remote whose books the library shows (ADR 0010). Every connected remote
 * is offered, plus any a book on this device still belongs to, so the books of
 * a disconnected backend or a removed catalog stay reachable.
 */
const LibrarySourceSection: React.FC = () => {
  const _ = useTranslation();
  const { envConfig } = useEnv();
  const { settings } = useSettingsStore();
  const library = useLibraryStore((state) => state.library);
  const currentRemote = getCurrentRemote(settings);

  const { options, labelsByKey } = useMemo(() => {
    const keys = new Set<BookRemote>(['bookroom', 'local', ...getActiveFileSyncBackends(settings)]);
    for (const catalog of settings.opdsCatalogs ?? []) {
      if (!catalog.deletedAt) keys.add(opdsRemote(catalog));
    }
    const counts = new Map<BookRemote, number>();
    for (const book of library) {
      if (!book.deletedAt) {
        const remote = bookRemote(book);
        keys.add(remote);
        counts.set(remote, (counts.get(remote) ?? 0) + 1);
      }
    }
    keys.add(currentRemote);
    const labelOf = (key: BookRemote): string =>
      key === 'bookroom'
        ? 'BookRoom'
        : key === 'local'
          ? _('This Device')
          : isFileSyncRemote(key)
            ? cloudProviderDisplayName(key)
            : catalogOfRemote(settings, key)?.name?.trim() || 'OPDS';
    const labels = new Map<BookRemote, string>();
    const opts = [...keys].map((key) => {
      const baseLabel = labelOf(key);
      labels.set(key, baseLabel);
      const count = counts.get(key) ?? 0;
      return { value: key, label: `${baseLabel} (${count})` };
    });
    return { options: opts, labelsByKey: labels };
  }, [_, settings, library, currentRemote]);

  const handleChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const nextRemote = event.target.value as BookRemote;
    saveSysSettings(envConfig, 'currentRemote', nextRemote);
    const remoteLabel = labelsByKey.get(nextRemote) ?? nextRemote;
    eventDispatcher.dispatch('toast', {
      type: 'info',
      message: _('Switched remote to {{remote}}', { remote: remoteLabel }),
      timeout: 2000,
    });
  };

  return (
    <BoxedList
      title={_('Library Remote')}
      description={_(
        'The library shows books from one remote at a time. Each book syncs its reading lists, progress, and notes only with its own remote.',
      )}
      data-setting-id='settings.integrations.librarySource'
    >
      <SettingsRow label={_('Current Remote')}>
        <SettingsSelect
          value={currentRemote}
          onChange={handleChange}
          options={options}
          ariaLabel={_('Current Remote')}
        />
      </SettingsRow>
    </BoxedList>
  );
};

export default LibrarySourceSection;
