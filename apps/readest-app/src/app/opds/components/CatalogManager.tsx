'use client';

import clsx from 'clsx';
import dayjs from 'dayjs';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  IoAdd,
  IoBook,
  IoEllipsisVertical,
  IoEyeOff,
  IoEye,
  IoCloudDownloadOutline,
} from 'react-icons/io5';
import { MdChevronRight, MdDragIndicator } from 'react-icons/md';
import {
  RiBankLine,
  RiBook2Line,
  RiBookOpenLine,
  RiCloudFill,
  RiFireLine,
  RiLockUnlockLine,
  RiSearchLine,
} from 'react-icons/ri';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import Alert from '@/components/Alert';
import Dropdown from '@/components/Dropdown';
import Menu from '@/components/Menu';
import MenuItem from '@/components/MenuItem';
import { useRouter } from 'next/navigation';
import { useOptionalAuth } from '@/context/AuthContext';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { isTauriAppPlatform, isWebAppPlatform } from '@/services/environment';
import { getServerUrl, normalizeServerUrl } from '@/services/bookroom/session';
import { getCurrentRemote } from '@/services/remote';
import { useCustomOPDSStore } from '@/store/customOPDSStore';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import { useSettingsStore } from '@/store/settingsStore';
import { ensurePassphraseUnlocked } from '@/services/sync/passphraseGate';
import { isCredentialsSyncEnabled } from '@/services/sync/syncCategories';
import { isSyncError } from '@/libs/errors';
import { OPDSCatalog } from '@/types/opds';
import type { SearchSource } from '@/types/searchSource';
import { allowsSelfSignedCert } from '@/utils/tls';
import { eventDispatcher } from '@/utils/event';
import { SectionTitle } from '@/components/settings/primitives';
import { deleteSubscriptionState, loadSubscriptionState } from '@/services/opds';
import { POPULAR_CATALOGS } from '@/services/opds/popularCatalogs';
import type { OPDSSubscriptionState } from '@/services/opds/types';
import { getUnaddedPopularCatalogs, validateOPDSURL } from '../utils/opdsUtils';
import { FailedDownloadsDialog } from './FailedDownloadsDialog';
import {
  formatCustomHeadersInput,
  hasCustomHeaders,
  parseCustomHeadersInput,
} from '@/utils/customHeaders';
import ModalPortal from '@/components/ModalPortal';

const POPULAR_CATALOG_ICONS: Record<string, React.ElementType> = {
  gutenberg: RiBankLine,
  standardebooks: RiBookOpenLine,
  manybooks: RiBook2Line,
  'unglue.it': RiLockUnlockLine,
  firesidefolio: RiFireLine,
};

function renderCatalogIcon(catalog: OPDSCatalog) {
  const Icon = POPULAR_CATALOG_ICONS[catalog.id];
  if (Icon) {
    return <Icon aria-hidden='true' className='text-base-content/70 h-4 w-4 shrink-0' />;
  }
  if (catalog.icon) {
    return (
      <span aria-hidden='true' className='shrink-0'>
        {catalog.icon}
      </span>
    );
  }
  return null;
}

async function validateOPDSCatalog(
  url: string,
  username?: string,
  password?: string,
  customHeaders?: Record<string, string>,
  allowSelfSignedCert?: boolean,
): Promise<{ valid: boolean; error?: string }> {
  const result = await validateOPDSURL(
    url,
    username,
    password,
    isWebAppPlatform(),
    customHeaders,
    allowSelfSignedCert,
  );
  return { valid: result.isValid, error: result.error };
}

/**
 * Debounce window for the auto-download enable trigger. Toggling the switch
 * on schedules the `check-opds-subscriptions` dispatch via setTimeout;
 * toggling off within this window cancels the pending dispatch. Gives users
 * a chance to undo an accidental enable before any actual download starts.
 */
const AUTO_DOWNLOAD_DEBOUNCE_MS = 5000;

const EMPTY_NEW_CATALOG: {
  name: string;
  url: string;
  description: string;
  username: string;
  password: string;
  customHeadersInput: string;
  proxyConsent: boolean;
  autoDownload: boolean;
  allowSelfSignedCert: boolean;
  progressSync: OPDSCatalog['progressSync'];
} = {
  name: '',
  url: '',
  description: '',
  username: '',
  password: '',
  customHeadersInput: '',
  proxyConsent: false,
  autoDownload: false,
  allowSelfSignedCert: true,
  progressSync: undefined,
};

interface SourceFormState {
  name: string;
  url: string;
  group: string;
  anonymous: boolean;
  username: string;
  password: string;
  allowSelfSignedCert: boolean;
  viaProxy: boolean;
}

const EMPTY_SOURCE_FORM: SourceFormState = {
  name: '',
  url: '',
  group: '',
  anonymous: true,
  username: '',
  password: '',
  allowSelfSignedCert: true,
  viaProxy: false,
};

interface BookRoomPrimaryCardProps {
  serverUrl: string | null;
  username?: string;
  onOpen: () => void;
}

function BookRoomPrimaryCard({ serverUrl, username, onOpen }: BookRoomPrimaryCardProps) {
  const _ = useTranslation();
  return (
    <div
      role='button'
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
      className={clsx(
        'card eink-bordered bg-base-100 border-base-200 hover:bg-base-300 flex cursor-pointer flex-col border transition-colors duration-150',
        'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
      )}
    >
      <div className='flex flex-1 flex-col gap-2.5 px-4 pb-3 pt-4'>
        <div className='flex items-start justify-between gap-2'>
          <h4 className='flex min-w-0 flex-1 items-center gap-1.5 text-sm font-semibold'>
            <RiCloudFill aria-hidden='true' className='text-primary h-4 w-4 shrink-0' />
            <span className='truncate'>{_('BookRoom Library')}</span>
          </h4>
          <span className='badge badge-primary badge-outline badge-xs shrink-0'>BookRoom</span>
        </div>
        <p className='text-base-content/70 line-clamp-1 text-xs leading-relaxed'>
          {username
            ? _('Connected as {{user}}', { user: username })
            : _('Browse your primary BookRoom server library')}
        </p>
        <p
          className='text-base-content/55 truncate text-[11px]'
          title={serverUrl || _('BookRoom Server')}
        >
          {serverUrl || _('Primary Library')}
        </p>
        <div className='mt-auto flex items-center justify-between gap-2 pt-1'>
          <span className='badge badge-ghost badge-xs'>
            {username ? _('Connected') : _('Not signed in')}
          </span>
        </div>
      </div>
    </div>
  );
}

interface SearchSourceCardProps {
  source: SearchSource;
  onOpen: (source: SearchSource) => void;
  onEdit: (source: SearchSource) => void;
  onToggleEnabled: (source: SearchSource) => void;
  onRemove: (id: string) => void;
}

function SearchSourceCard({
  source,
  onOpen,
  onEdit,
  onToggleEnabled,
  onRemove,
}: SearchSourceCardProps) {
  const _ = useTranslation();
  return (
    <div
      role='button'
      tabIndex={0}
      onClick={() => onOpen(source)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(source);
        }
      }}
      className={clsx(
        'card eink-bordered bg-base-100 border-base-200 hover:bg-base-300 flex cursor-pointer flex-col border transition-colors duration-150',
        'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
        !source.enabled && 'opacity-70',
      )}
    >
      <div className='flex flex-1 flex-col gap-2.5 px-4 pb-3 pt-4'>
        <div className='flex items-start justify-between gap-2'>
          <h4 className='flex min-w-0 flex-1 items-center gap-1.5 text-sm font-semibold'>
            <RiSearchLine aria-hidden='true' className='text-base-content/70 h-4 w-4 shrink-0' />
            <span className='truncate'>{source.name}</span>
          </h4>
          <span className='badge badge-ghost badge-xs shrink-0'>{_('Search Source')}</span>
          <div
            className='-me-1.5 -mt-1 shrink-0'
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <Dropdown
              label={_('Catalog actions')}
              className='dropdown-bottom dropdown-end'
              buttonClassName='text-base-content/55 hover:bg-base-200 hover:text-base-content focus-visible:ring-base-content/15 flex h-7 w-7 items-center justify-center rounded-md transition-colors duration-150 focus-visible:outline-hidden focus-visible:ring-2'
              toggleButton={<IoEllipsisVertical className='h-4 w-4' />}
            >
              <Menu className='dropdown-content no-triangle border-base-300 z-20 mt-1 min-w-[8rem] rounded-lg border shadow-lg'>
                <MenuItem noIcon transient label={_('Edit')} onClick={() => onEdit(source)} />
                <MenuItem
                  noIcon
                  transient
                  label={source.enabled ? _('Disable') : _('Enable')}
                  onClick={() => onToggleEnabled(source)}
                />
                <MenuItem
                  noIcon
                  transient
                  label={_('Remove')}
                  onClick={() => onRemove(source.id)}
                />
              </Menu>
            </Dropdown>
          </div>
        </div>

        <p className='text-base-content/55 truncate text-[11px]' title={source.url}>
          {source.url}
        </p>

        <div className='mt-auto flex flex-wrap items-center gap-1.5 pt-1'>
          <span
            className={clsx(
              'badge badge-xs',
              source.enabled ? 'badge-primary badge-outline' : 'badge-ghost',
            )}
          >
            {source.enabled ? _('Enabled') : _('Disabled')}
          </span>
          {source.group && <span className='badge badge-ghost badge-xs'>{source.group}</span>}
          {source.anonymous && <span className='badge badge-outline badge-xs'>{_('Public')}</span>}
          {source.viaProxy && isTauriAppPlatform() && (
            <span className='badge badge-info badge-outline badge-xs'>{_('Proxied')}</span>
          )}
        </div>
      </div>
    </div>
  );
}

interface CatalogCardProps {
  catalog: OPDSCatalog;
  subState: OPDSSubscriptionState | undefined;
  /** False when there is nothing to reorder (a single catalog); hides the handle. */
  reorderable: boolean;
  onOpen: (catalog: OPDSCatalog) => void;
  onEdit: (catalog: OPDSCatalog) => void;
  onRemove: (id: string) => void;
  /** Opens the confirmation alert rather than flipping the switch (#5746). */
  onRequestToggleAutoDownload: (id: string) => void;
  onShowFailed: (id: string) => void;
}

/**
 * One "My Catalogs" card. Split out of CatalogManager because `useSortable`
 * is a hook and cannot be called from inside a `.map()` callback.
 */
function CatalogCard({
  catalog,
  subState,
  reorderable,
  onOpen,
  onEdit,
  onRemove,
  onRequestToggleAutoDownload,
  onShowFailed,
}: CatalogCardProps) {
  const _ = useTranslation();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: catalog.id,
    disabled: !reorderable,
  });

  const lastCheckedAt = subState?.lastCheckedAt ?? 0;
  const failedCount = subState?.failedEntries.length ?? 0;
  const showSubscriptionStatus =
    catalog.autoDownload && subState && (lastCheckedAt > 0 || failedCount > 0);

  return (
    // Whole card is the browse trigger. Uses role='button' (not
    // a real <button>) because it nests other interactive
    // elements: the drag handle, 3-dot menu, auto-download toggle,
    // and failed-downloads link. Inner controls call
    // e.stopPropagation() so their clicks don't bubble.
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        // Keep the dragged card visible, just dimmed, so the user can tell
        // which one is moving.
        opacity: isDragging ? 0.6 : 1,
      }}
      role='button'
      tabIndex={catalog.disabled ? -1 : 0}
      onClick={() => !catalog.disabled && onOpen(catalog)}
      onKeyDown={(e) => {
        if (catalog.disabled) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(catalog);
        }
      }}
      className={clsx(
        'card eink-bordered bg-base-100 border-base-200 group/card flex flex-col border transition-colors duration-150',
        'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
        isDragging && 'z-10 shadow-md',
        catalog.disabled ? 'cursor-not-allowed opacity-60' : 'hover:bg-base-300 cursor-pointer',
      )}
    >
      <div className='flex flex-1 flex-col gap-2.5 px-4 pb-2 pt-4'>
        {/* Header: drag handle + icon + name | overflow menu (Edit / Remove). */}
        <div className='flex items-start justify-between gap-2'>
          {reorderable && (
            // The handle is the only element carrying drag listeners, so the
            // rest of the card stays a plain browse target. stopPropagation on
            // the wrapper (not the button — that would clobber dnd-kit's own
            // onKeyDown) keeps handle clicks and Space/arrow keys from also
            // browsing the catalog.
            <div
              className='-ms-1.5 -mt-1 shrink-0'
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
            >
              {/* Sized to match the 3-dot menu trigger rather than carrying
                  `touch-target`: that class inflates the hit area to 44px via
                  a ::before, which here would bleed an invisible dead zone
                  over the catalog name and swallow taps meant to browse. */}
              <button
                type='button'
                className='text-base-content/45 hover:bg-base-200 hover:text-base-content focus-visible:ring-base-content/15 flex h-7 w-7 cursor-grab touch-none items-center justify-center rounded-md transition-colors duration-150 focus-visible:outline-hidden focus-visible:ring-2 active:cursor-grabbing'
                {...attributes}
                {...listeners}
                aria-label={_('Drag to reorder')}
                title={_('Drag to reorder')}
              >
                <MdDragIndicator className='h-4 w-4' />
              </button>
            </div>
          )}
          <h4 className='flex min-w-0 flex-1 items-center gap-1.5 text-sm font-semibold'>
            {renderCatalogIcon(catalog)}
            <span className='truncate'>{catalog.name}</span>
          </h4>
          <span className='badge badge-ghost badge-xs shrink-0'>OPDS</span>
          {/* stopPropagation on the trigger wrapper so opening
              the menu doesn't also browse the catalog.
              The Dropdown component itself handles floating the
              menu via daisyui's `.dropdown .dropdown-content`
              position:absolute rule — don't add !relative here
              or the menu inlines into the card layout. */}
          <div
            className='-me-1.5 -mt-1 shrink-0'
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <Dropdown
              label={_('Catalog actions')}
              className='dropdown-bottom dropdown-end'
              buttonClassName='text-base-content/55 hover:bg-base-200 hover:text-base-content focus-visible:ring-base-content/15 flex h-7 w-7 items-center justify-center rounded-md transition-colors duration-150 focus-visible:outline-hidden focus-visible:ring-2'
              toggleButton={<IoEllipsisVertical className='h-4 w-4' />}
            >
              <Menu className='dropdown-content no-triangle border-base-300 z-20 mt-1 min-w-[8rem] rounded-lg border shadow-lg'>
                <MenuItem noIcon transient label={_('Edit')} onClick={() => onEdit(catalog)} />
                <MenuItem
                  noIcon
                  transient
                  label={_('Remove')}
                  onClick={() => onRemove(catalog.id)}
                />
              </Menu>
            </Dropdown>
          </div>
        </div>

        {/* Description (optional) — single line in My Catalogs
            to keep cards compact and consistent in height
            regardless of description length. */}
        {catalog.description && (
          <p className='text-base-content/70 line-clamp-1 text-xs leading-relaxed'>
            {catalog.description}
          </p>
        )}

        {/* URL — quieter, mono-ish */}
        <p className='text-base-content/55 truncate text-[11px]' title={catalog.url}>
          {catalog.url}
        </p>

        {/* Auto-download row — label and toggle live in a SAME
            flex line (items-center → vertically centered with
            each other). Subline sits beneath as a sibling.
            The subline always renders (with &nbsp; placeholder
            when no status data) so the row's total height stays
            constant — toggling AD on/off or sync-status data
            arriving via opds-sync-complete never shifts the
            card. Browse is the whole-card click; stopPropagation
            on the label so toggling doesn't also browse. */}
        <div className='mt-auto flex flex-col gap-0.5'>
          <label
            onClick={(e) => e.stopPropagation()}
            className={clsx(
              'flex items-center justify-between gap-2',
              catalog.disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
            )}
          >
            <span className='text-base-content/80 inline-flex items-center gap-1.5 text-xs'>
              <IoCloudDownloadOutline className='h-3.5 w-3.5' />
              {_('Auto-download')}
            </span>
            <input
              type='checkbox'
              className='toggle toggle-sm toggle-primary shrink-0'
              checked={!!catalog.autoDownload}
              disabled={!!catalog.disabled}
              onChange={() => onRequestToggleAutoDownload(catalog.id)}
            />
          </label>
          <span className='text-base-content/55 truncate text-[11px] leading-tight'>
            {showSubscriptionStatus ? (
              <>
                {lastCheckedAt > 0 && (
                  <span>
                    {_('Last synced {{when}}', {
                      when: dayjs(lastCheckedAt).fromNow(),
                    })}
                  </span>
                )}
                {failedCount > 0 && (
                  <>
                    {lastCheckedAt > 0 && <span aria-hidden> · </span>}
                    <button
                      type='button'
                      onClick={(e) => {
                        e.stopPropagation();
                        onShowFailed(catalog.id);
                      }}
                      className='text-error hover:underline'
                    >
                      {_('{{count}} failed', { count: failedCount })}
                    </button>
                  </>
                )}
              </>
            ) : (
              // &nbsp; reserves line-height so the row above
              // stays anchored at a consistent vertical position.
              <>&nbsp;</>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

interface CatalogManagerProps {
  /**
   * When true, the panel title block (h1 + description) is hidden because
   * the host renders its own header (e.g. SubPageHeader inside Settings →
   * Integrations). The OPDS dialog and standalone /opds page leave this off
   * so the title shows.
   */
  inSubPage?: boolean;
}

/**
 * Box size shared by the catalog manager dialog (`OPDSDialog`) and the
 * Add/Edit Catalog form it opens on top of itself. The form used to take
 * daisyUI's `modal-box` default — narrower than the manager behind it, and
 * tall enough to run off the bottom of a 1280x800 window — so both windows now
 * size from this one string. `sm:`-only: below that breakpoint each dialog
 * keeps its own full-width mobile treatment.
 */
export const CATALOG_DIALOG_BOX_CLASS =
  'sm:min-w-[520px] sm:w-3/4 sm:h-[85%] sm:max-w-(--breakpoint-sm)!';

export function CatalogManager({ inSubPage = false }: CatalogManagerProps = {}) {
  const _ = useTranslation();
  const router = useRouter();
  const { envConfig, appService } = useEnv();
  const auth = useOptionalAuth();
  const user = auth?.user ?? null;
  const settings = useSettingsStore((s) => s.settings);
  const progressSyncId = useId();
  const progressSyncHelpId = useId();
  // Hydrate the store from settings on mount; all CRUD goes through it
  // so the replica-sync push fires automatically. The local `catalogs`
  // mirror tracks the visible (non-deleted) entries; we keep the
  // setState wrapper so `useEffect` consumers (subscriptions) re-fire
  // when the list changes.
  const allCatalogs = useCustomOPDSStore((s) => s.catalogs);
  const storeSearchSources = useSearchSourceStore((s) => s.sources);
  const [catalogs, setCatalogs] = useState<OPDSCatalog[]>(() =>
    useCustomOPDSStore.getState().getAvailableCatalogs(),
  );
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [addProtocol, setAddProtocol] = useState<'opds' | 'bookroom'>('opds');
  const [editingCatalogId, setEditingCatalogId] = useState<string | null>(null);
  const [editingSourceId, setEditingSourceId] = useState<string | null>(null);
  const [newCatalog, setNewCatalog] = useState(EMPTY_NEW_CATALOG);
  const [sourceForm, setSourceForm] = useState<SourceFormState>(EMPTY_SOURCE_FORM);
  const [showPassword, setShowPassword] = useState(false);
  const [urlError, setUrlError] = useState('');
  const [headerError, setHeaderError] = useState('');
  const [proxyConsentError, setProxyConsentError] = useState('');
  const [isValidating, setIsValidating] = useState(false);
  const serverUrl = typeof window !== 'undefined' ? getServerUrl() : null;
  const showBookRoomPrimary =
    getCurrentRemote(settings) === 'bookroom' || Boolean(serverUrl || user);
  const searchSources = useMemo(() => {
    const raw =
      storeSearchSources.length > 0 ? storeSearchSources : (settings?.searchSources ?? []);
    return raw
      .filter((s) => !s.deletedAt)
      .sort((a, b) => {
        if (a.sortOrder === undefined && b.sortOrder === undefined) {
          return (b.addedAt || 0) - (a.addedAt || 0);
        }
        if (a.sortOrder === undefined) return -1;
        if (b.sortOrder === undefined) return 1;
        return a.sortOrder - b.sortOrder;
      });
  }, [storeSearchSources, settings?.searchSources]);
  // Only surface popular catalogs the user hasn't already added; otherwise an
  // added entry would render in both sections and read as a duplicate (#4782).
  const popularCatalogs = appService?.isOnlineCatalogsAccessible
    ? getUnaddedPopularCatalogs(POPULAR_CATALOGS, catalogs)
    : [];
  const [subscriptionStates, setSubscriptionStates] = useState<
    Record<string, OPDSSubscriptionState>
  >({});
  const [failedDialogCatalogId, setFailedDialogCatalogId] = useState<string | null>(null);
  // Auto-download is a one-tap trigger for a potentially huge download, and
  // the toggle sits on a scrollable list — easy to hit by accident, worst of
  // all on slow-refreshing e-ink screens (#5746). Flipping it from the list
  // now only opens this confirmation; the switch itself never mutates.
  const [confirmAutoDownloadId, setConfirmAutoDownloadId] = useState<string | null>(null);
  const confirmAutoDownloadCatalog = confirmAutoDownloadId
    ? catalogs.find((c) => c.id === confirmAutoDownloadId)
    : undefined;

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const reloadSubscriptionStates = useCallback(async () => {
    if (!appService) return;
    const eligible = catalogs.filter((c) => c.autoDownload);
    const entries = await Promise.all(
      eligible.map(async (c) => [c.id, await loadSubscriptionState(appService, c.id)] as const),
    );
    setSubscriptionStates(Object.fromEntries(entries));
  }, [appService, catalogs]);

  useEffect(() => {
    reloadSubscriptionStates();
  }, [reloadSubscriptionStates]);

  useEffect(() => {
    const handler = () => {
      reloadSubscriptionStates();
    };
    eventDispatcher.on('opds-sync-complete', handler);
    return () => eventDispatcher.off('opds-sync-complete', handler);
  }, [reloadSubscriptionStates]);
  const hasSensitiveWebOPDSInput =
    newCatalog.username.trim().length > 0 ||
    newCatalog.password.trim().length > 0 ||
    newCatalog.customHeadersInput.trim().length > 0;
  const isWebCatalogProxyWarningRequired = isWebAppPlatform() && hasSensitiveWebOPDSInput;

  // Hydrate from settings + persist when the store mutates. Loading
  // happens once per mount; the store handles backfilling contentId
  // for legacy entries.
  useEffect(() => {
    void useCustomOPDSStore.getState().loadCustomOPDSCatalogs(envConfig);
    void useSearchSourceStore.getState().loadSearchSources(envConfig);
  }, [envConfig]);

  // Surface the latest store state into the local mirror used by
  // subscriptions / dialog rendering. Goes through getAvailableCatalogs so
  // the rendered order is the store's display order — drag-to-reorder stamps
  // sortOrder against exactly this sequence, so the two must not diverge.
  useEffect(() => {
    setCatalogs(useCustomOPDSStore.getState().getAvailableCatalogs());
  }, [allCatalogs]);

  // Persist via the store (settings + replica push), then update local
  // mirror. Replica sync fan-out happens inside the store mutators.
  const persistMutation = () => {
    void useCustomOPDSStore.getState().saveCustomOPDSCatalogs(envConfig);
  };

  const handleAddCatalog = async () => {
    if (!newCatalog.name || !newCatalog.url) return;

    const parsedHeaders = parseCustomHeadersInput(newCatalog.customHeadersInput);
    if (parsedHeaders.error) {
      setHeaderError(parsedHeaders.error);
      return;
    }

    const urlLower = newCatalog.url.trim().toLowerCase();
    if (!urlLower.startsWith('http://') && !urlLower.startsWith('https://')) {
      setUrlError(_('URL must start with http:// or https://'));
      return;
    }

    if (isWebCatalogProxyWarningRequired && !newCatalog.proxyConsent) {
      setProxyConsentError(
        _(
          'Please confirm that this OPDS connection will be proxied through your BookRoom server on the web app before continuing.',
        ),
      );
      return;
    }

    setIsValidating(true);
    setUrlError('');
    setHeaderError('');
    setProxyConsentError('');

    const validation = await validateOPDSCatalog(
      newCatalog.url,
      newCatalog.username || undefined,
      newCatalog.password || undefined,
      parsedHeaders.headers,
      newCatalog.allowSelfSignedCert,
    );

    if (!validation.valid) {
      setUrlError(validation.error || _('Invalid OPDS catalog. Please check the URL.'));
      setIsValidating(false);
      return;
    }

    const customHeaders = hasCustomHeaders(parsedHeaders.headers)
      ? parsedHeaders.headers
      : undefined;

    // If the user provided credentials, unlock (or set up) the sync
    // passphrase BEFORE saving. The crypto middleware drops creds
    // from the push when the session is locked, so this gate is what
    // turns the credentials into actual cross-device sync. User
    // cancel = save proceeds without sync (the catalog still works
    // locally with the entered creds).
    //
    // Skip the prompt entirely when credentials sync is disabled — in
    // that mode the creds stay device-local by design and never need
    // the passphrase, so prompting would be both pointless and
    // confusing (Settings → Sync → Credentials toggle).
    const hasCredentials = !!(newCatalog.username || newCatalog.password);
    if (hasCredentials && isCredentialsSyncEnabled()) {
      try {
        await ensurePassphraseUnlocked();
      } catch (err) {
        if (!(isSyncError(err) && err.code === 'NO_PASSPHRASE')) {
          // Surface unexpected errors; cancel-by-user is silent.
          setUrlError(err instanceof Error ? err.message : String(err));
          setIsValidating(false);
          return;
        }
        // User cancelled the prompt — save locally without encrypted sync.
      }
    }

    if (editingCatalogId) {
      useCustomOPDSStore.getState().updateCatalog(editingCatalogId, {
        name: newCatalog.name,
        url: newCatalog.url,
        description: newCatalog.description || undefined,
        username: newCatalog.username || undefined,
        password: newCatalog.password || undefined,
        customHeaders,
        autoDownload: newCatalog.autoDownload || undefined,
        allowSelfSignedCert: newCatalog.allowSelfSignedCert,
        progressSync: newCatalog.progressSync,
      });
    } else {
      useCustomOPDSStore.getState().addCatalog({
        id: Date.now().toString(),
        name: newCatalog.name,
        url: newCatalog.url,
        description: newCatalog.description || undefined,
        username: newCatalog.username || undefined,
        password: newCatalog.password || undefined,
        customHeaders,
        autoDownload: newCatalog.autoDownload || undefined,
        allowSelfSignedCert: newCatalog.allowSelfSignedCert,
        progressSync: newCatalog.progressSync,
      });
    }
    persistMutation();

    setNewCatalog(EMPTY_NEW_CATALOG);
    setSourceForm(EMPTY_SOURCE_FORM);
    setAddProtocol('opds');
    setUrlError('');
    setHeaderError('');
    setProxyConsentError('');
    setIsValidating(false);
    setEditingCatalogId(null);
    setEditingSourceId(null);
    setShowAddDialog(false);
  };

  const handleSaveSearchSource = async () => {
    const name = sourceForm.name.trim();
    const rawUrl = sourceForm.url.trim();
    if (!name || !rawUrl) return;

    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeServerUrl(rawUrl);
    } catch {
      setUrlError(_('Invalid server URL'));
      return;
    }

    const anonymous = sourceForm.anonymous;
    const username = anonymous ? '' : sourceForm.username.trim();
    const password = anonymous ? '' : sourceForm.password;
    const hasCreds = Boolean(!anonymous && (username || password));

    setIsValidating(true);
    setUrlError('');
    setHeaderError('');
    setProxyConsentError('');

    if (hasCreds && isCredentialsSyncEnabled()) {
      try {
        await ensurePassphraseUnlocked();
      } catch (err) {
        if (!(isSyncError(err) && err.code === 'NO_PASSPHRASE')) {
          setUrlError(err instanceof Error ? err.message : String(err));
          setIsValidating(false);
          return;
        }
      }
    }

    const searchSourceStore = useSearchSourceStore.getState();
    try {
      if (editingSourceId) {
        const existing = searchSourceStore.getSource(editingSourceId);
        searchSourceStore.updateSource(editingSourceId, {
          name,
          url: normalizedUrl,
          group: sourceForm.group.trim() || undefined,
          anonymous: anonymous || (!username && !password && !existing?.password),
          username: anonymous ? '' : username || '',
          password: anonymous ? '' : password || (existing?.password && !username ? '' : undefined),
          allowSelfSignedCert: sourceForm.allowSelfSignedCert,
          viaProxy: sourceForm.viaProxy,
        });
      } else {
        searchSourceStore.addSource({
          name,
          url: normalizedUrl,
          group: sourceForm.group.trim() || undefined,
          enabled: true,
          anonymous: anonymous || !hasCreds,
          username: username || undefined,
          password: password || undefined,
          allowSelfSignedCert: sourceForm.allowSelfSignedCert,
          viaProxy: sourceForm.viaProxy,
        });
      }
      await searchSourceStore.saveSearchSources(envConfig);
    } catch (err) {
      setUrlError(err instanceof Error ? err.message : String(err));
      setIsValidating(false);
      return;
    }

    setNewCatalog(EMPTY_NEW_CATALOG);
    setSourceForm(EMPTY_SOURCE_FORM);
    setAddProtocol('opds');
    setUrlError('');
    setShowPassword(false);
    setIsValidating(false);
    setEditingCatalogId(null);
    setEditingSourceId(null);
    setShowAddDialog(false);
  };

  const handleEditCatalog = (catalog: OPDSCatalog) => {
    setAddProtocol('opds');
    setEditingSourceId(null);
    setNewCatalog({
      name: catalog.name,
      url: catalog.url,
      description: catalog.description || '',
      username: catalog.username || '',
      password: catalog.password || '',
      customHeadersInput: formatCustomHeadersInput(catalog.customHeaders),
      proxyConsent: false,
      autoDownload: catalog.autoDownload || false,
      allowSelfSignedCert: allowsSelfSignedCert(catalog),
      progressSync: catalog.progressSync,
    });
    setEditingCatalogId(catalog.id);
    setShowAddDialog(true);
  };

  const handleEditSearchSource = (source: SearchSource) => {
    setAddProtocol('bookroom');
    setEditingCatalogId(null);
    setEditingSourceId(source.id);
    setSourceForm({
      name: source.name,
      url: source.url,
      group: source.group ?? '',
      anonymous: source.anonymous,
      username: source.username ?? '',
      password: source.password ?? '',
      allowSelfSignedCert: allowsSelfSignedCert(source),
      viaProxy: Boolean(source.viaProxy),
    });
    setUrlError('');
    setHeaderError('');
    setProxyConsentError('');
    setShowAddDialog(true);
  };

  const handleToggleSearchSource = async (source: SearchSource) => {
    const store = useSearchSourceStore.getState();
    store.updateSource(source.id, { enabled: !source.enabled });
    await store.saveSearchSources(envConfig);
  };

  const handleRemoveSearchSource = async (id: string) => {
    const store = useSearchSourceStore.getState();
    store.removeSource(id);
    await store.saveSearchSources(envConfig);
  };

  const handleAddPopularCatalog = (popularCatalog: OPDSCatalog) => {
    if (catalogs.some((c) => c.url === popularCatalog.url)) {
      return;
    }
    useCustomOPDSStore.getState().addCatalog({ ...popularCatalog });
    persistMutation();
  };

  const handleRemoveCatalog = (id: string) => {
    useCustomOPDSStore.getState().removeCatalog(id);
    persistMutation();
    if (appService) {
      // Don't await — leftover state files are harmless and we don't want to
      // block UI removal if the filesystem call fails.
      void deleteSubscriptionState(appService, id);
    }
  };

  // Per-catalog pending timeouts for the debounced auto-download trigger.
  // Each catalog's enable schedules its own timer; toggling off cancels just
  // that catalog's pending dispatch (other catalogs' timers are untouched).
  const pendingAutoDownloadTimeouts = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // Clear any pending auto-download timers when the panel unmounts so we
  // don't fire dispatches against a torn-down React tree.
  useEffect(() => {
    const timeouts = pendingAutoDownloadTimeouts.current;
    return () => {
      timeouts.forEach(clearTimeout);
      timeouts.clear();
    };
  }, []);

  const handleToggleAutoDownload = (id: string) => {
    const target = catalogs.find((c) => c.id === id);
    if (!target) return;
    const wasEnabled = !!target.autoDownload;
    useCustomOPDSStore.getState().updateCatalog(id, { autoDownload: !wasEnabled });
    persistMutation();

    // Cancel any pending sync trigger for this catalog — covers both:
    //   - rapid on/off toggles (user clicked by accident, reverted in time)
    //   - on → off → on (a fresh debounce window starts on the next enable)
    const pending = pendingAutoDownloadTimeouts.current.get(id);
    if (pending) {
      clearTimeout(pending);
      pendingAutoDownloadTimeouts.current.delete(id);
    }

    // When enabling, schedule the sync after the debounce window. If the user
    // toggles off again within the window, the cancel above intercepts the
    // dispatch so no download starts.
    if (!wasEnabled) {
      const timeoutId = setTimeout(() => {
        pendingAutoDownloadTimeouts.current.delete(id);
        eventDispatcher.dispatch('check-opds-subscriptions');
      }, AUTO_DOWNLOAD_DEBOUNCE_MS);
      pendingAutoDownloadTimeouts.current.set(id, timeoutId);
    }
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const ids = catalogs.map((c) => c.id);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    useCustomOPDSStore.getState().reorderCatalogs(arrayMove(ids, from, to));
    persistMutation();
  };

  const handleOpenCatalog = (catalog: OPDSCatalog) => {
    const params = new URLSearchParams({ url: catalog.url });
    params.set('id', catalog.id);
    // When opened from inside Settings → Integrations → Online Library,
    // tag the URL so the browser's close handler can return us here
    // instead of falling back to the standalone library OPDS dialog.
    if (inSubPage) {
      params.set('from', 'settings-integrations');
    }
    router.push(`/catalog?${params.toString()}`);
  };

  const handleOpenBookRoomSource = (sourceId: string) => {
    const params = new URLSearchParams({
      protocol: 'bookroom',
      source: sourceId,
    });
    if (inSubPage) {
      params.set('from', 'settings-integrations');
    }
    router.push(`/catalog?${params.toString()}`);
  };

  const handleCloseDialog = () => {
    setShowAddDialog(false);
    setAddProtocol('opds');
    setNewCatalog(EMPTY_NEW_CATALOG);
    setSourceForm(EMPTY_SOURCE_FORM);
    setUrlError('');
    setHeaderError('');
    setProxyConsentError('');
    setShowPassword(false);
    setEditingCatalogId(null);
    setEditingSourceId(null);
  };

  const selectedProgressSync = newCatalog.progressSync;
  const isSelectedProgressSyncConfigured =
    !selectedProgressSync ||
    (selectedProgressSync === 'kosync'
      ? Boolean(settings?.kosync?.enabled)
      : selectedProgressSync === 'grimmory'
        ? Boolean(settings?.grimmory?.enabled)
        : Boolean(settings?.bookorbit?.enabled));
  const selectedProgressSyncLabel =
    selectedProgressSync === 'kosync'
      ? _('KOReader Sync')
      : selectedProgressSync === 'grimmory'
        ? 'Grimmory'
        : 'BookOrbit';

  const openProgressSyncSettings = () => {
    if (!selectedProgressSync) return;
    handleCloseDialog();
    const store = useSettingsStore.getState();
    store.setRequestedPanel('Integrations');
    store.setRequestedSubPage(selectedProgressSync);
    store.setSettingsDialogOpen(true);
  };

  return (
    <div className='container max-w-2xl'>
      {!inSubPage && (
        <div className='mb-8'>
          <h1 className='mb-1.5 text-lg font-semibold tracking-tight'>
            {appService?.isOnlineCatalogsAccessible ? _('Online Library') : _('OPDS Catalogs')}
          </h1>
          <p className='text-base-content/70 text-sm leading-relaxed'>
            {appService?.isOnlineCatalogsAccessible
              ? _('Browse BookRoom libraries, search sources, and OPDS catalogs')
              : _('Browse and download books from online catalogs')}
          </p>
        </div>
      )}

      {/* My Catalogs */}
      <section className='mb-10 text-base'>
        <div className='mb-3 flex items-center justify-between'>
          <SectionTitle>{_('My Catalogs')}</SectionTitle>
          <button
            type='button'
            onClick={() => {
              setAddProtocol('opds');
              setEditingCatalogId(null);
              setEditingSourceId(null);
              setNewCatalog(EMPTY_NEW_CATALOG);
              setSourceForm(EMPTY_SOURCE_FORM);
              setUrlError('');
              setHeaderError('');
              setProxyConsentError('');
              setShowAddDialog(true);
            }}
            className='eink-bordered border-base-200 hover:border-base-300 hover:bg-base-200/60 focus-visible:ring-base-content/15 inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium transition-colors duration-150 focus-visible:outline-hidden focus-visible:ring-2'
          >
            <IoAdd aria-hidden='true' className='h-4 w-4' />
            {_('Add Catalog')}
          </button>
        </div>

        {!showBookRoomPrimary && searchSources.length === 0 && catalogs.length === 0 ? (
          <div className='eink-bordered border-base-300 rounded-lg border-2 border-dashed p-12 text-center'>
            <IoBook aria-hidden='true' className='text-base-content/40 mx-auto mb-4 h-12 w-12' />
            <h3 className='mb-2 font-semibold'>{_('No catalogs yet')}</h3>
            <p className='text-base-content/70 mb-4 text-sm'>
              {_('Add your first OPDS catalog to start browsing books')}
            </p>
            <button
              type='button'
              onClick={() => {
                setAddProtocol('opds');
                setEditingCatalogId(null);
                setEditingSourceId(null);
                setShowAddDialog(true);
              }}
              className='btn btn-primary btn-sm'
            >
              {_('Add Your First Catalog')}
            </button>
          </div>
        ) : (
          <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
            {showBookRoomPrimary && (
              <BookRoomPrimaryCard
                serverUrl={serverUrl}
                username={user?.username}
                onOpen={() => handleOpenBookRoomSource('primary')}
              />
            )}
            {searchSources.map((source) => (
              <SearchSourceCard
                key={source.id}
                source={source}
                onOpen={(s) => handleOpenBookRoomSource(s.id)}
                onEdit={handleEditSearchSource}
                onToggleEnabled={(s) => void handleToggleSearchSource(s)}
                onRemove={(id) => void handleRemoveSearchSource(id)}
              />
            ))}
            {catalogs.length > 0 && (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={handleDragEnd}
              >
                {/* rectSortingStrategy (not the vertical one) because this list is
                    a two-column grid from `sm:` up. */}
                <SortableContext items={catalogs.map((c) => c.id)} strategy={rectSortingStrategy}>
                  {catalogs.map((catalog) => (
                    <CatalogCard
                      key={catalog.id}
                      catalog={catalog}
                      subState={subscriptionStates[catalog.id]}
                      reorderable={catalogs.length > 1}
                      onOpen={handleOpenCatalog}
                      onEdit={handleEditCatalog}
                      onRemove={handleRemoveCatalog}
                      onRequestToggleAutoDownload={setConfirmAutoDownloadId}
                      onShowFailed={setFailedDialogCatalogId}
                    />
                  ))}
                </SortableContext>
              </DndContext>
            )}
          </div>
        )}
      </section>

      {/* Popular Catalogs */}
      <section className={clsx('text-base', popularCatalogs.length === 0 && 'hidden')}>
        <SectionTitle className='mb-3'>{_('Popular Catalogs')}</SectionTitle>
        <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
          {popularCatalogs.map((catalog) => (
            <div
              key={catalog.id}
              className='card eink-bordered bg-base-100 border-base-200 flex flex-col border'
            >
              <div className='flex flex-1 flex-col gap-2.5 p-4'>
                <h4>
                  <button
                    type='button'
                    onClick={() => handleOpenCatalog(catalog)}
                    className='flex w-full min-w-0 items-center gap-1.5 rounded-xs text-start text-sm font-semibold transition-colors duration-150 hover:underline focus-visible:underline focus-visible:outline-hidden'
                  >
                    {renderCatalogIcon(catalog)}
                    <span className='truncate'>{catalog.name}</span>
                  </button>
                </h4>
                {catalog.description && (
                  <p className='text-base-content/70 line-clamp-2 text-xs leading-relaxed'>
                    {_(catalog.description)}
                  </p>
                )}
                <div className='border-base-200 mt-auto flex items-center justify-end gap-1 border-t pt-3'>
                  <button
                    type='button'
                    onClick={() => handleAddPopularCatalog(catalog)}
                    className='hover:bg-base-200 focus-visible:ring-base-content/15 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-hidden focus-visible:ring-2'
                  >
                    <IoAdd aria-hidden='true' className='h-4 w-4' />
                    {_('Add')}
                  </button>
                  <button
                    type='button'
                    onClick={() => handleOpenCatalog(catalog)}
                    className='hover:bg-base-200 focus-visible:ring-base-content/15 inline-flex items-center gap-0.5 rounded-md px-2 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-hidden focus-visible:ring-2'
                  >
                    {_('Browse')}
                    <MdChevronRight aria-hidden='true' className='h-4 w-4' />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Add/Edit Catalog Dialog */}
      {showAddDialog && (
        <ModalPortal>
          <dialog open className='modal modal-open'>
            <div
              className={clsx('modal-box sm:max-h-full sm:max-w-full', CATALOG_DIALOG_BOX_CLASS)}
            >
              <h3 className='mb-4 text-lg font-semibold tracking-tight'>
                {editingSourceId
                  ? _('Edit Search Source')
                  : editingCatalogId
                    ? _('Edit OPDS Catalog')
                    : addProtocol === 'bookroom'
                      ? _('Add Search Source')
                      : _('Add OPDS Catalog')}
              </h3>
              {!editingCatalogId && !editingSourceId && (
                <div className='mb-4 flex flex-col gap-1.5'>
                  <span className='px-1 text-xs font-medium text-base-content/70'>
                    {_('Protocol')}
                  </span>
                  <div role='group' aria-label={_('Protocol')} className='grid grid-cols-2 gap-2'>
                    <button
                      type='button'
                      aria-pressed={addProtocol === 'opds'}
                      onClick={() => {
                        setAddProtocol('opds');
                        setUrlError('');
                        setHeaderError('');
                        setProxyConsentError('');
                        setShowPassword(false);
                      }}
                      disabled={isValidating}
                      className={clsx(
                        'rounded-lg border px-3 py-2 text-xs font-medium transition-colors',
                        addProtocol === 'opds'
                          ? 'border-primary not-eink:bg-primary not-eink:text-primary-content eink-contrast'
                          : 'eink-bordered border-base-300 bg-base-100 hover:bg-base-200 text-base-content',
                      )}
                    >
                      {_('OPDS Catalog')}
                    </button>
                    <button
                      type='button'
                      aria-pressed={addProtocol === 'bookroom'}
                      onClick={() => {
                        setAddProtocol('bookroom');
                        setUrlError('');
                        setHeaderError('');
                        setProxyConsentError('');
                        setShowPassword(false);
                      }}
                      disabled={isValidating}
                      className={clsx(
                        'rounded-lg border px-3 py-2 text-xs font-medium transition-colors',
                        addProtocol === 'bookroom'
                          ? 'border-primary not-eink:bg-primary not-eink:text-primary-content eink-contrast'
                          : 'eink-bordered border-base-300 bg-base-100 hover:bg-base-200 text-base-content',
                      )}
                    >
                      {_('BookRoom / Search Source')}
                    </button>
                  </div>
                </div>
              )}
              {addProtocol === 'bookroom' || editingSourceId ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSaveSearchSource();
                  }}
                  className='space-y-4'
                >
                  <div className='flex flex-col'>
                    <div className='flex select-none items-center justify-between px-1 py-2'>
                      <span className='text-sm'>{_('Name')} *</span>
                    </div>
                    <input
                      type='text'
                      value={sourceForm.name}
                      onChange={(e) => setSourceForm({ ...sourceForm, name: e.target.value })}
                      placeholder={_('e.g. Community Library')}
                      className='input eink-bordered placeholder:text-sm'
                      disabled={isValidating}
                      required
                    />
                  </div>

                  <div className='flex flex-col'>
                    <div className='flex select-none items-center justify-between px-1 py-2'>
                      <span className='text-sm'>{_('Server URL')} *</span>
                    </div>
                    <input
                      type='url'
                      value={sourceForm.url}
                      onChange={(e) => {
                        setSourceForm({ ...sourceForm, url: e.target.value });
                        setUrlError('');
                      }}
                      placeholder='https://books.example.com'
                      className='input eink-bordered placeholder:text-sm'
                      disabled={isValidating}
                      required
                    />
                    {urlError && (
                      <div className='flex select-none items-center justify-between px-1 py-2'>
                        <span className='text-xs text-error'>{urlError}</span>
                      </div>
                    )}
                  </div>

                  <div className='flex flex-col'>
                    <div className='flex select-none items-center justify-between px-1 py-2'>
                      <span className='text-sm'>{_('Group (optional)')}</span>
                    </div>
                    <input
                      type='text'
                      value={sourceForm.group}
                      onChange={(e) => setSourceForm({ ...sourceForm, group: e.target.value })}
                      placeholder={_('e.g. Public')}
                      className='input eink-bordered placeholder:text-sm'
                      disabled={isValidating}
                    />
                  </div>

                  <div className='flex flex-col'>
                    <label className='flex cursor-pointer select-none items-center justify-start gap-3 p-0'>
                      <input
                        type='checkbox'
                        className='toggle toggle-sm toggle-primary'
                        checked={sourceForm.anonymous}
                        onChange={(e) =>
                          setSourceForm({ ...sourceForm, anonymous: e.target.checked })
                        }
                        disabled={isValidating}
                      />
                      <div>
                        <span className='text-sm'>{_('Anonymous access')}</span>
                        <p className='text-base-content/60 text-xs'>
                          {_('Connect without username or password')}
                        </p>
                      </div>
                    </label>
                  </div>

                  {!sourceForm.anonymous && (
                    <>
                      <div className='flex flex-col'>
                        <div className='flex select-none items-center justify-between px-1 py-2'>
                          <span className='text-sm'>{_('Username')}</span>
                        </div>
                        <input
                          type='text'
                          value={sourceForm.username}
                          onChange={(e) =>
                            setSourceForm({ ...sourceForm, username: e.target.value })
                          }
                          placeholder={_('Username')}
                          className='input eink-bordered placeholder:text-sm'
                          disabled={isValidating}
                          autoComplete='username'
                        />
                      </div>

                      <div className='flex flex-col'>
                        <div className='flex select-none items-center justify-between px-1 py-2'>
                          <span className='text-sm'>{_('Password')}</span>
                        </div>
                        <div className='relative'>
                          <input
                            type={showPassword ? 'text' : 'password'}
                            value={sourceForm.password}
                            onChange={(e) =>
                              setSourceForm({ ...sourceForm, password: e.target.value })
                            }
                            placeholder={editingSourceId ? _('Unchanged if blank') : _('Password')}
                            className='input eink-bordered w-full pr-10 placeholder:text-sm'
                            disabled={isValidating}
                            autoComplete='new-password'
                          />
                          <button
                            type='button'
                            onClick={() => setShowPassword(!showPassword)}
                            aria-label={showPassword ? _('Hide password') : _('Show password')}
                            aria-pressed={showPassword}
                            className='btn btn-ghost btn-sm btn-square absolute right-1 top-1/2 -translate-y-1/2'
                          >
                            {showPassword ? (
                              <IoEyeOff aria-hidden='true' className='h-4 w-4' />
                            ) : (
                              <IoEye aria-hidden='true' className='h-4 w-4' />
                            )}
                          </button>
                        </div>
                      </div>
                    </>
                  )}

                  {isTauriAppPlatform() && (
                    <>
                      <div className='flex flex-col'>
                        <label className='flex cursor-pointer select-none items-center justify-start gap-3 p-0'>
                          <input
                            type='checkbox'
                            className='toggle toggle-sm toggle-primary'
                            checked={sourceForm.allowSelfSignedCert}
                            onChange={(e) =>
                              setSourceForm({
                                ...sourceForm,
                                allowSelfSignedCert: e.target.checked,
                              })
                            }
                            disabled={isValidating}
                          />
                          <div>
                            <span className='text-sm'>{_('Allow Self-Signed Certificate')}</span>
                            <p className='text-base-content/60 text-xs'>
                              {_(
                                'Skips certificate checks for this server. Turn it off if the server has a valid certificate',
                              )}
                            </p>
                          </div>
                        </label>
                      </div>

                      <div className='flex flex-col'>
                        <label className='flex cursor-pointer select-none items-center justify-start gap-3 p-0'>
                          <input
                            type='checkbox'
                            className='toggle toggle-sm toggle-primary'
                            checked={sourceForm.viaProxy}
                            onChange={(e) =>
                              setSourceForm({ ...sourceForm, viaProxy: e.target.checked })
                            }
                            disabled={isValidating}
                          />
                          <div>
                            <span className='text-sm'>{_('Route via BookRoom Server')}</span>
                            <p className='text-base-content/60 text-xs'>
                              {_(
                                'Proxy requests through your signed-in BookRoom server instead of connecting directly.',
                              )}
                            </p>
                          </div>
                        </label>
                      </div>
                    </>
                  )}

                  <div className='modal-action gap-3'>
                    <button
                      type='button'
                      onClick={handleCloseDialog}
                      disabled={isValidating}
                      className={clsx(
                        'eink-bordered',
                        'h-10 rounded-lg px-4 text-sm font-medium',
                        'text-base-content hover:bg-base-200',
                        'transition-colors duration-150',
                        'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
                        'disabled:cursor-not-allowed disabled:opacity-60',
                        'disabled:hover:bg-transparent',
                      )}
                    >
                      {_('Cancel')}
                    </button>
                    <button
                      type='submit'
                      disabled={isValidating}
                      className={clsx(
                        'btn btn-contrast',
                        'h-10 min-h-10 rounded-lg border-0 px-5 text-sm font-medium',
                        'focus-visible:ring-base-content/40 focus-visible:outline-hidden focus-visible:ring-2',
                        isValidating && 'opacity-60',
                      )}
                    >
                      {editingSourceId ? _('Save Changes') : _('Add Source')}
                    </button>
                  </div>
                </form>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAddCatalog();
                  }}
                  className='space-y-4'
                >
                  <div className='flex flex-col'>
                    <div className='flex select-none items-center justify-between px-1 py-2'>
                      <span className='text-sm'>{_('Catalog Name')} *</span>
                    </div>
                    <input
                      type='text'
                      value={newCatalog.name}
                      onChange={(e) => setNewCatalog({ ...newCatalog, name: e.target.value })}
                      placeholder={_('My Calibre Library')}
                      className='input eink-bordered placeholder:text-sm'
                      disabled={isValidating}
                      required
                    />
                  </div>

                  <div className='flex flex-col'>
                    <div className='flex select-none items-center justify-between px-1 py-2'>
                      <span className='text-sm'>{_('OPDS URL')} *</span>
                    </div>
                    <input
                      type='url'
                      value={newCatalog.url}
                      onChange={(e) => {
                        setNewCatalog({ ...newCatalog, url: e.target.value });
                        setUrlError('');
                      }}
                      placeholder='https://example.com/opds'
                      className='input eink-bordered placeholder:text-sm'
                      disabled={isValidating}
                      required
                    />
                    {urlError && (
                      <div className='flex select-none items-center justify-between px-1 py-2'>
                        <span className='text-xs text-error'>{urlError}</span>
                      </div>
                    )}
                  </div>

                  <div className='flex flex-col'>
                    <label
                      htmlFor={progressSyncId}
                      className='flex select-none items-center justify-between px-1 py-2 text-sm'
                    >
                      {_('Sync Progress With')}
                    </label>
                    <select
                      id={progressSyncId}
                      aria-describedby={progressSyncHelpId}
                      value={newCatalog.progressSync ?? ''}
                      onChange={(e) =>
                        setNewCatalog({
                          ...newCatalog,
                          progressSync: (e.target.value ||
                            undefined) as OPDSCatalog['progressSync'],
                        })
                      }
                      className='select eink-bordered text-sm'
                      disabled={isValidating}
                    >
                      <option value=''>{_('None')}</option>
                      <option value='kosync'>{_('KOReader Sync')}</option>
                      <option value='grimmory'>Grimmory</option>
                      <option value='bookorbit'>BookOrbit</option>
                    </select>
                    <p id={progressSyncHelpId} className='text-base-content/65 px-1 pt-1 text-xs'>
                      {_(
                        'Progress and notes of books downloaded from this catalog sync through this service, using its account in Integrations',
                      )}
                    </p>
                    {selectedProgressSync && !isSelectedProgressSyncConfigured && (
                      <div
                        role='status'
                        className='eink-bordered border-warning/40 bg-warning/10 text-base-content mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed'
                      >
                        <span>
                          {_(
                            '{{service}} is not connected yet. Configure its account in Integrations for progress sync to work.',
                            { service: selectedProgressSyncLabel },
                          )}
                        </span>
                        <button
                          type='button'
                          onClick={openProgressSyncSettings}
                          className='btn btn-ghost btn-xs shrink-0 font-medium underline underline-offset-2 focus-visible:ring-base-content/30 focus-visible:outline-hidden focus-visible:ring-2'
                        >
                          {_('Configure')}
                        </button>
                      </div>
                    )}
                  </div>

                  {isTauriAppPlatform() && (
                    <div className='flex flex-col'>
                      <label className='flex cursor-pointer select-none items-center justify-start gap-3 p-0'>
                        <input
                          type='checkbox'
                          className='toggle toggle-sm toggle-primary'
                          checked={newCatalog.allowSelfSignedCert}
                          onChange={(e) =>
                            setNewCatalog({ ...newCatalog, allowSelfSignedCert: e.target.checked })
                          }
                          disabled={isValidating}
                        />
                        <div>
                          <span className='text-sm'>{_('Allow Self-Signed Certificate')}</span>
                          <p className='text-base-content/60 text-xs'>
                            {_(
                              'Skips certificate checks for this server. Turn it off if the server has a valid certificate',
                            )}
                          </p>
                        </div>
                      </label>
                    </div>
                  )}

                  <div className='flex flex-col'>
                    <div className='flex select-none items-center justify-between px-1 py-2'>
                      <span className='text-sm'>{_('Username (optional)')}</span>
                    </div>
                    <input
                      type='text'
                      value={newCatalog.username}
                      onChange={(e) => {
                        setNewCatalog({ ...newCatalog, username: e.target.value });
                        setProxyConsentError('');
                      }}
                      placeholder={_('Username')}
                      className='input eink-bordered placeholder:text-sm'
                      disabled={isValidating}
                      autoComplete='username'
                    />
                  </div>

                  <div className='flex flex-col'>
                    <div className='flex select-none items-center justify-between px-1 py-2'>
                      <span className='text-sm'>{_('Password (optional)')}</span>
                    </div>
                    <div className='relative'>
                      <input
                        type={showPassword ? 'text' : 'password'}
                        value={newCatalog.password}
                        onChange={(e) => {
                          setNewCatalog({ ...newCatalog, password: e.target.value });
                          setProxyConsentError('');
                        }}
                        placeholder={_('Password')}
                        className='input eink-bordered w-full pr-10 placeholder:text-sm'
                        disabled={isValidating}
                        autoComplete='current-password'
                      />
                      <button
                        type='button'
                        onClick={() => setShowPassword(!showPassword)}
                        aria-label={showPassword ? _('Hide password') : _('Show password')}
                        aria-pressed={showPassword}
                        className='btn btn-ghost btn-sm btn-square absolute right-1 top-1/2 -translate-y-1/2'
                      >
                        {showPassword ? (
                          <IoEyeOff aria-hidden='true' className='h-4 w-4' />
                        ) : (
                          <IoEye aria-hidden='true' className='h-4 w-4' />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className='flex flex-col'>
                    <div className='flex select-none items-center justify-between px-1 py-2'>
                      <span className='text-sm'>{_('Custom Headers (optional)')}</span>
                    </div>
                    <textarea
                      value={newCatalog.customHeadersInput}
                      onChange={(e) => {
                        setNewCatalog({ ...newCatalog, customHeadersInput: e.target.value });
                        setHeaderError('');
                        setProxyConsentError('');
                      }}
                      placeholder={formatCustomHeadersInput({
                        'CF-Access-Client-Id': 'your-client-id',
                        'CF-Access-Client-Secret': 'your-client-secret',
                      })}
                      className='textarea eink-bordered font-mono text-sm placeholder:text-xs'
                      rows={4}
                      disabled={isValidating}
                      spellCheck={false}
                    />
                    <div className='flex select-none items-center justify-between px-1 py-2'>
                      <span className='text-xs text-base-content/60'>
                        {_('Add one header per line using "Header-Name: value".')}
                      </span>
                    </div>
                    {headerError && (
                      <div className='flex select-none items-center justify-between px-1 pb-2 pt-0'>
                        <span className='text-xs text-error'>{headerError}</span>
                      </div>
                    )}
                  </div>

                  {isWebCatalogProxyWarningRequired && (
                    <div className='flex flex-col border-warning/30 bg-warning/10 rounded-lg border p-4'>
                      <label className='flex cursor-pointer select-none items-start justify-start gap-3 p-0'>
                        <input
                          type='checkbox'
                          className='checkbox checkbox-sm mt-0.5'
                          checked={newCatalog.proxyConsent}
                          onChange={(e) => {
                            setNewCatalog({ ...newCatalog, proxyConsent: e.target.checked });
                            setProxyConsentError('');
                          }}
                          disabled={isValidating}
                        />
                        <span className='text-sm leading-6'>
                          {_(
                            'I understand this OPDS connection will be proxied through your BookRoom server on the web app. If I do not trust this server with these credentials or headers, I should use the native app instead.',
                          )}
                        </span>
                      </label>
                      {proxyConsentError && (
                        <div className='flex select-none items-center justify-between px-0 pb-0 pt-2'>
                          <span className='text-xs text-error'>{proxyConsentError}</span>
                        </div>
                      )}
                    </div>
                  )}

                  <div className='flex flex-col'>
                    <div className='flex select-none items-center justify-between px-1 py-2'>
                      <span className='text-sm'>{_('Description (optional)')}</span>
                    </div>
                    <textarea
                      value={newCatalog.description}
                      onChange={(e) =>
                        setNewCatalog({ ...newCatalog, description: e.target.value })
                      }
                      placeholder={_('A brief description of this catalog')}
                      className='textarea eink-bordered text-sm placeholder:text-sm'
                      rows={2}
                      disabled={isValidating}
                    />
                  </div>

                  <div className='flex flex-col'>
                    <label className='flex cursor-pointer select-none items-center justify-start gap-3 p-0'>
                      <input
                        type='checkbox'
                        className='toggle toggle-sm toggle-primary'
                        checked={newCatalog.autoDownload}
                        onChange={(e) =>
                          setNewCatalog({ ...newCatalog, autoDownload: e.target.checked })
                        }
                        disabled={isValidating}
                      />
                      <div>
                        <span className='text-sm'>{_('Auto-download new items')}</span>
                        <p className='text-base-content/60 text-xs'>
                          {_('Automatically download new publications when the app syncs')}
                        </p>
                      </div>
                    </label>
                  </div>

                  <div className='modal-action gap-3'>
                    <button
                      type='button'
                      onClick={handleCloseDialog}
                      disabled={isValidating}
                      className={clsx(
                        'eink-bordered',
                        'h-10 rounded-lg px-4 text-sm font-medium',
                        'text-base-content hover:bg-base-200',
                        'transition-colors duration-150',
                        'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
                        'disabled:cursor-not-allowed disabled:opacity-60',
                        'disabled:hover:bg-transparent',
                      )}
                    >
                      {_('Cancel')}
                    </button>
                    <button
                      type='submit'
                      disabled={isValidating}
                      className={clsx(
                        'btn btn-contrast',
                        'h-10 min-h-10 rounded-lg border-0 px-5 text-sm font-medium',
                        'focus-visible:ring-base-content/40 focus-visible:outline-hidden focus-visible:ring-2',
                        isValidating && 'opacity-60',
                      )}
                    >
                      {isValidating ? (
                        <>
                          <span className='loading loading-spinner loading-sm'></span>
                          {_('Validating...')}
                        </>
                      ) : editingCatalogId ? (
                        _('Save Changes')
                      ) : (
                        _('Add Catalog')
                      )}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </dialog>
        </ModalPortal>
      )}

      {confirmAutoDownloadCatalog && (
        <ModalPortal>
          <Alert
            title={
              confirmAutoDownloadCatalog.autoDownload
                ? _('Stop auto-downloading from “{{name}}”?', {
                    name: confirmAutoDownloadCatalog.name,
                  })
                : _('Auto-download from “{{name}}”?', { name: confirmAutoDownloadCatalog.name })
            }
            message={
              confirmAutoDownloadCatalog.autoDownload
                ? _(
                    'New publications from this catalog will no longer be downloaded automatically.',
                  )
                : _(
                    'BookRoom will automatically download every new publication from this catalog when the app syncs. This may download a large number of books.',
                  )
            }
            confirmLabel={confirmAutoDownloadCatalog.autoDownload ? _('Turn Off') : _('Enable')}
            confirmButtonClassName={
              confirmAutoDownloadCatalog.autoDownload ? 'btn-contrast' : 'btn-warning'
            }
            onCancel={() => setConfirmAutoDownloadId(null)}
            onConfirm={() => {
              handleToggleAutoDownload(confirmAutoDownloadCatalog.id);
              setConfirmAutoDownloadId(null);
            }}
          />
        </ModalPortal>
      )}

      {failedDialogCatalogId && (
        <FailedDownloadsDialog
          catalogId={failedDialogCatalogId}
          catalogName={catalogs.find((c) => c.id === failedDialogCatalogId)?.name ?? ''}
          onClose={() => {
            setFailedDialogCatalogId(null);
            // The dialog mutates failedEntries / knownEntryIds — refresh the
            // status row so changes are visible without waiting for a sync.
            reloadSubscriptionStates();
          }}
        />
      )}
    </div>
  );
}
