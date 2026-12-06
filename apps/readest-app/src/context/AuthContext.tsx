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
  getSession,
  logout as endSession,
  onAccountReset,
  refreshSession,
  SESSION_CHANGE_EVENT,
  type BookRoomSession,
  type BookRoomUser,
} from '@/services/bookroom/session';
import { clearServerBookCoverCache } from '@/services/bookroom/api';
import { clearAllSearchSourceSessions } from '@/services/bookroom/externalSession';
import { cryptoSession } from '@/libs/crypto/session';
import { replicaSyncClient } from '@/libs/replicaSyncClient';
import { clearVerificationSample } from '@/services/sync/passphraseGate';
import { resetReplicaPullSessionState } from '@/hooks/useReplicaPull';
import { getInitializedAppService } from '@/services/environment';
import { isOnBookRoom } from '@/services/remote';
import { transferManager } from '@/services/transferManager';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';

/**
 * Clear BookRoom-scoped local state when signing out or switching to a
 * different BookRoom user/server so prior account transfers, cursors, covers,
 * and `bookroom`-remote books can never leak into or merge with another
 * account. Non-BookRoom books (local, file-sync, OPDS) are preserved intact.
 */
export const cleanupBookRoomAccountData = () => {
  clearServerBookCoverCache();
  clearAllSearchSourceSessions();
  cryptoSession.lock();
  replicaSyncClient.invalidateReplicaKeysCache();
  clearVerificationSample();
  resetReplicaPullSessionState();
  transferManager.clearBookRoomTransfers?.();

  const appService = getInitializedAppService();

  const settingsStore = useSettingsStore.getState?.();
  const settings = settingsStore?.settings;
  if (settings) {
    const hasCursors =
      (settings.lastSyncedAtBooks ?? 0) !== 0 ||
      (settings.lastSyncedAtConfigs ?? 0) !== 0 ||
      (settings.lastSyncedAtNotes ?? 0) !== 0 ||
      (settings.lastSyncedAtReplicas && Object.keys(settings.lastSyncedAtReplicas).length > 0);
    const hasSearchSourceCiphers = settings.searchSources?.some((s) => !!s.lastSeenCipher);
    if (hasCursors || hasSearchSourceCiphers) {
      const nextSettings = {
        ...settings,
        lastSyncedAtBooks: 0,
        lastSyncedAtConfigs: 0,
        lastSyncedAtNotes: 0,
        lastSyncedAtReplicas: {},
        ...(hasSearchSourceCiphers && settings.searchSources
          ? {
              searchSources: settings.searchSources.map(({ lastSeenCipher: _c, ...rest }) => rest),
            }
          : {}),
      };
      settingsStore.setSettings?.(nextSettings);
      if (appService && nextSettings.version) {
        void appService.saveSettings(nextSettings).catch((err) => {
          console.warn('Failed to persist reset sync cursors on account switch:', err);
        });
      }
    }
  }

  const libraryStore = useLibraryStore.getState?.();
  const library = libraryStore?.library;
  if (library?.some(isOnBookRoom)) {
    const remaining = library.filter((book) => !isOnBookRoom(book));
    libraryStore.setLibrary(remaining);
    if (appService && libraryStore.libraryLoaded) {
      void appService.saveLibraryBooks(remaining).catch((err) => {
        console.warn('Failed to persist library after removing BookRoom books:', err);
      });
    }
  }
};

if (typeof onAccountReset === 'function') {
  onAccountReset(cleanupBookRoomAccountData);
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

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [session, setSession] = useState<BookRoomSession | null>(() => getSession());
  const activeUserIdRef = useRef<string | null>(session?.user?.id ?? null);

  // The session store is shared by every window and refreshes itself; follow
  // it rather than keeping a second copy that could drift.
  useEffect(() => {
    const sync = () => {
      const next = getSession();
      const nextUserId = next?.user?.id ?? null;
      if (activeUserIdRef.current && nextUserId && activeUserIdRef.current !== nextUserId) {
        cleanupBookRoomAccountData();
      }
      activeUserIdRef.current = nextUserId;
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
    const nextUserId = next?.user?.id ?? null;
    if (activeUserIdRef.current && nextUserId && activeUserIdRef.current !== nextUserId) {
      cleanupBookRoomAccountData();
    }
    activeUserIdRef.current = nextUserId;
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
