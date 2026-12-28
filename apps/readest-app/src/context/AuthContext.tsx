'use client';

import {
  createContext,
  useState,
  useContext,
  useCallback,
  useMemo,
  ReactNode,
  useEffect,
  useRef,
} from 'react';
import {
  getServerUrl,
  getSession,
  logout as endSession,
  onAccountReset,
  onSessionExpired,
  refreshSession,
  SESSION_CHANGE_EVENT,
  type BookRoomSession,
  type BookRoomUser,
} from '@/services/bookroom/session';
import { clearServerBookCoverCache } from '@/services/bookroom/api';
import { cryptoSession } from '@/libs/crypto/session';
import { replicaSyncClient } from '@/libs/replicaSyncClient';
import { clearVerificationSample } from '@/services/sync/passphraseGate';
import { resetReplicaPullSessionState } from '@/hooks/useReplicaPull';
import { getInitializedAppService } from '@/services/environment';
import { transferManager } from '@/services/transferManager';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import { clearLibrarySwrSnapshots } from '@/app/library/utils/mergeSyncedBooks';

export function isBookRoomSyncedBook(book: { remote?: string }): boolean {
  return book.remote === 'bookroom';
}

let cleanupGeneration = 0;
let cleanupPersistChain: Promise<void> = Promise.resolve();

/**
 * Clear BookRoom-scoped local state when signing out or switching to a
 * different BookRoom user/server so prior account transfers, cursors, covers,
 * and `bookroom`-remote books can never leak into or merge with another
 * account. Non-BookRoom books (local, file-sync, OPDS) are preserved intact.
 */
export const cleanupBookRoomAccountData = () => {
  clearServerBookCoverCache();
  clearLibrarySwrSnapshots();
  cryptoSession.lock();
  replicaSyncClient.invalidateReplicaKeysCache();
  clearVerificationSample();
  resetReplicaPullSessionState();
  transferManager.clearBookRoomTransfers?.();

  const appService = getInitializedAppService();

  let settingsToPersist: ReturnType<typeof useSettingsStore.getState>['settings'] | null = null;
  const settingsStore = useSettingsStore.getState?.();
  const settings = settingsStore?.settings;
  if (settings) {
    const hasCursors =
      (settings.lastSyncedAtBooks ?? 0) !== 0 ||
      (settings.lastSyncedAtConfigs ?? 0) !== 0 ||
      (settings.lastSyncedAtNotes ?? 0) !== 0 ||
      (settings.lastSyncedAtReplicas && Object.keys(settings.lastSyncedAtReplicas).length > 0);
    const hasHiddenShelves =
      Array.isArray(settings.hiddenShelves) && settings.hiddenShelves.length > 0;
    if (hasCursors || hasHiddenShelves) {
      const nextSettings = {
        ...settings,
        lastSyncedAtBooks: 0,
        lastSyncedAtConfigs: 0,
        lastSyncedAtNotes: 0,
        lastSyncedAtReplicas: {},
        hiddenShelves: [],
      };
      settingsStore.setSettings?.(nextSettings);
      if (appService && nextSettings.version) {
        settingsToPersist = nextSettings;
      }
    }
  }

  let libraryToPersist: ReturnType<typeof useLibraryStore.getState>['library'] | null = null;
  const libraryStore = useLibraryStore.getState?.();
  const library = libraryStore?.library;
  if (library?.some(isBookRoomSyncedBook)) {
    const remaining = library.filter((book) => !isBookRoomSyncedBook(book));
    libraryStore.setLibrary(remaining);
    if (appService && libraryStore.libraryLoaded) {
      libraryToPersist = remaining;
    }
  }

  if (appService && (settingsToPersist || libraryToPersist)) {
    const gen = ++cleanupGeneration;
    cleanupPersistChain = cleanupPersistChain
      .then(async () => {
        if (gen !== cleanupGeneration) return;
        if (settingsToPersist) {
          const liveSettings = useSettingsStore.getState?.()?.settings;
          const liveHasNewData =
            liveSettings &&
            ((liveSettings.lastSyncedAtBooks ?? 0) !== 0 ||
              (liveSettings.lastSyncedAtConfigs ?? 0) !== 0 ||
              (liveSettings.lastSyncedAtNotes ?? 0) !== 0 ||
              (liveSettings.lastSyncedAtReplicas &&
                Object.keys(liveSettings.lastSyncedAtReplicas).length > 0) ||
              (Array.isArray(liveSettings.hiddenShelves) && liveSettings.hiddenShelves.length > 0));
          if (!liveHasNewData) {
            await appService.saveSettings(settingsToPersist).catch((err) => {
              console.warn('Failed to persist reset sync cursors on account switch:', err);
            });
          }
        }
        if (gen !== cleanupGeneration) return;
        if (libraryToPersist) {
          const liveLibrary = useLibraryStore.getState?.()?.library;
          if (liveLibrary?.some(isBookRoomSyncedBook)) return;
          await appService.saveLibraryBooks(libraryToPersist, { replace: true }).catch((err) => {
            console.warn('Failed to persist library after removing BookRoom books:', err);
          });
        }
      })
      .catch(() => {});
  }
};

/**
 * Lock sensitive in-memory state and stop in-flight transfers when a session
 * expires without wiping the user's cached BookRoom library or sync cursors.
 * Re-signing into the same account resumes incrementally; signing into a
 * different account still runs `cleanupBookRoomAccountData()`.
 */
export const lockBookRoomSessionData = () => {
  clearServerBookCoverCache();
  cryptoSession.lock();
  replicaSyncClient.invalidateReplicaKeysCache();
  clearVerificationSample();
  resetReplicaPullSessionState();
  transferManager.clearBookRoomTransfers?.();
};

const accountResetRegistered = typeof onAccountReset === 'function';
if (accountResetRegistered) {
  onAccountReset(cleanupBookRoomAccountData);
}
if (typeof onSessionExpired === 'function') {
  onSessionExpired(lockBookRoomSessionData);
}

interface AuthContextType {
  token: string | null;
  user: BookRoomUser | null;
  /** Adopt a session just issued by `login()` in `services/bookroom/session`. */
  login: (session: BookRoomSession) => void;
  logout: () => Promise<void>;
  refresh: () => Promise<boolean>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const getAccountKey = (next: BookRoomSession | null): string | null => {
  const userId = next?.user?.id ?? null;
  if (!userId) return null;
  return `${getServerUrl() ?? ''}\0${userId}`;
};

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [session, setSession] = useState<BookRoomSession | null>(() => getSession());
  const activeUserIdRef = useRef<string | null>(getAccountKey(session));

  // The session store is shared by every window and refreshes itself; follow
  // it rather than keeping a second copy that could drift.
  useEffect(() => {
    const sync = () => {
      const next = getSession();
      const nextAccountKey = getAccountKey(next);
      if (
        !accountResetRegistered &&
        activeUserIdRef.current &&
        activeUserIdRef.current !== nextAccountKey
      ) {
        cleanupBookRoomAccountData();
      }
      activeUserIdRef.current = nextAccountKey;
      setSession(next);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith('bookroom:')) sync();
    };
    window.addEventListener(SESSION_CHANGE_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(SESSION_CHANGE_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const login = useCallback((next: BookRoomSession) => {
    const nextAccountKey = getAccountKey(next);
    if (activeUserIdRef.current && activeUserIdRef.current !== nextAccountKey) {
      cleanupBookRoomAccountData();
    }
    activeUserIdRef.current = nextAccountKey;
    setSession(next);
  }, []);
  const logout = useCallback(async () => {
    activeUserIdRef.current = null;
    await endSession();
  }, []);
  const refresh = useCallback(() => refreshSession(), []);

  const value = useMemo(
    () => ({
      token: session?.accessToken ?? null,
      user: session?.user ?? null,
      login,
      logout,
      refresh,
    }),
    [session, login, logout, refresh],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider');
  return context;
};

export const useOptionalAuth = (): AuthContextType | null => {
  return useContext(AuthContext) ?? null;
};
