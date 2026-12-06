import type { IconType } from 'react-icons';
import { MdDevices } from 'react-icons/md';
import { RiCloudFill, RiCloudLine, RiRssLine } from 'react-icons/ri';

import { catalogOfRemote, getCurrentRemote, isFileSyncRemote } from '@/services/remote';
import { cloudProviderDisplayName } from '@/services/sync/cloudSyncProvider';
import type { BookRemote } from '@/types/book';
import type { SearchSource } from '@/types/searchSource';
import type { SystemSettings } from '@/types/settings';

export function hasActiveExternalSearchSource(
  storeSources: SearchSource[],
  settingsSources?: SearchSource[],
): boolean {
  const effective = storeSources.length > 0 ? storeSources : (settingsSources ?? []);
  return effective.some((s) => !s.deletedAt && s.enabled);
}

export function getRemoteDisplay(
  settings: SystemSettings | null | undefined,
  translate: (key: string) => string,
): {
  currentRemote: BookRemote;
  label: string;
  Icon: IconType;
} {
  const currentRemote = getCurrentRemote(settings);
  const label =
    currentRemote === 'bookroom'
      ? 'BookRoom'
      : currentRemote === 'local'
        ? translate('This Device')
        : isFileSyncRemote(currentRemote)
          ? cloudProviderDisplayName(currentRemote)
          : catalogOfRemote(settings, currentRemote)?.name?.trim() || 'OPDS';
  const Icon =
    currentRemote === 'bookroom'
      ? RiCloudFill
      : currentRemote === 'local'
        ? MdDevices
        : isFileSyncRemote(currentRemote)
          ? RiCloudLine
          : RiRssLine;
  return { currentRemote, label, Icon };
}
