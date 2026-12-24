import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { HiOutlineFolder } from 'react-icons/hi';
import { MdVisibilityOff } from 'react-icons/md';
import Dialog from '@/components/Dialog';
import { Toggle } from '@/components/primitives/toggle';
import BoxedList from '@/components/settings/primitives/BoxedList';
import SettingsRow from '@/components/settings/primitives/SettingsRow';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import type { ServerShelf } from '@/services/bookroom/api';
import { getSession } from '@/services/bookroom/session';
import {
  applyShelfVisibilityChange,
  buildHiddenShelfEntries,
  syncHiddenShelvesFromServer,
  type HiddenShelfEntry,
} from '@/services/bookshelves/hiddenShelves';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';

interface HiddenShelvesDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

const INDENT_STEP_PX = 18;
const MAX_INDENT_DEPTH = 6;

const HiddenShelvesDialog: React.FC<HiddenShelvesDialogProps> = ({ isOpen, onClose }) => {
  const _ = useTranslation();
  const { envConfig } = useEnv();
  const libraryBooks = useLibraryStore((s) => s.library);
  const hiddenShelves = useSettingsStore((s) => s.settings.hiddenShelves);
  const [serverShelves, setServerShelves] = useState<ServerShelf[]>([]);
  const [pendingPaths, setPendingPaths] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (!isOpen || !getSession()) return;
    const controller = new AbortController();
    void syncHiddenShelvesFromServer(envConfig, controller.signal).then((result) => {
      if (!controller.signal.aborted && result) {
        setServerShelves(result.items);
      }
    });
    return () => controller.abort();
  }, [envConfig, isOpen]);

  const entries = useMemo(
    () => buildHiddenShelfEntries(libraryBooks, serverShelves, hiddenShelves),
    [libraryBooks, serverShelves, hiddenShelves],
  );

  const handleToggle = useCallback(
    async (entry: HiddenShelfEntry) => {
      if (!entry.hiddenDirectly && entry.hidingAncestor) return;
      setPendingPaths((prev) => {
        const next = new Set(prev);
        next.add(entry.path);
        return next;
      });
      try {
        await applyShelfVisibilityChange(envConfig, entry.path, !entry.hiddenDirectly, {
          fallbackErrorMessage: _('Failed to update shelf visibility.'),
        });
      } finally {
        setPendingPaths((prev) => {
          const next = new Set(prev);
          next.delete(entry.path);
          return next;
        });
      }
    },
    [envConfig, _],
  );

  return (
    <Dialog
      id='hidden-shelves-dialog'
      isOpen={isOpen}
      title={_('Hidden shelves')}
      onClose={onClose}
      useOverlayScroll
    >
      <div className='space-y-4 py-2'>
        <p className='text-base-content/70 text-sm'>
          {_('Hidden shelves are removed from the home screen and widgets, but remain searchable.')}
        </p>
        {entries.length === 0 ? (
          <div className='eink-bordered border-base-200 bg-base-100 rounded-xl border px-4 py-8 text-center'>
            <p className='text-base-content/80 text-sm font-medium'>{_('No shelves yet')}</p>
            <p className='text-base-content/60 mt-1 text-xs'>
              {_('Group books into folders to hide or show them here.')}
            </p>
          </div>
        ) : (
          <BoxedList>
            {entries.map((entry) => {
              const inheritedOnly = !entry.hiddenDirectly && entry.hidingAncestor !== null;
              const isHidden = entry.hiddenDirectly || inheritedOnly;
              const isBusy = pendingPaths.has(entry.path);
              const indentPx = Math.min(entry.depth, MAX_INDENT_DEPTH) * INDENT_STEP_PX;
              const description = inheritedOnly
                ? _('Hidden by {{parent}}', { parent: entry.hidingAncestor })
                : _('{{count}} book(s)', { count: entry.count });

              return (
                <SettingsRow
                  key={entry.path}
                  asLabel
                  disabled={inheritedOnly || isBusy}
                  label={
                    <span
                      className='flex min-w-0 items-center gap-2'
                      style={indentPx > 0 ? { paddingInlineStart: `${indentPx}px` } : undefined}
                      title={entry.path}
                    >
                      {isHidden ? (
                        <MdVisibilityOff
                          aria-hidden='true'
                          className='text-base-content/60 h-4 w-4 shrink-0'
                        />
                      ) : (
                        <HiOutlineFolder
                          aria-hidden='true'
                          className='text-base-content/60 h-4 w-4 shrink-0'
                        />
                      )}
                      <span className='truncate'>{entry.name}</span>
                      {inheritedOnly && (
                        <span className='text-base-content/50 shrink-0 text-xs'>
                          ({entry.count})
                        </span>
                      )}
                    </span>
                  }
                  description={
                    <span
                      style={indentPx > 0 ? { paddingInlineStart: `${indentPx}px` } : undefined}
                      className='block truncate'
                    >
                      {description}
                    </span>
                  }
                >
                  <Toggle
                    aria-label={entry.path}
                    checked={isHidden}
                    disabled={inheritedOnly || isBusy}
                    onChange={() => void handleToggle(entry)}
                  />
                </SettingsRow>
              );
            })}
          </BoxedList>
        )}
      </div>
    </Dialog>
  );
};

export default HiddenShelvesDialog;
