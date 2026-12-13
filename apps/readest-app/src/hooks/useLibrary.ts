import { useEffect, useRef, useState } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';

export const useLibrary = () => {
  const { envConfig } = useEnv();
  const setLibrary = useLibraryStore((s) => s.setLibrary);
  const storeLibraryLoaded = useLibraryStore((s) => s.libraryLoaded);
  const hasReadSettings = useSettingsStore((s) => Boolean(s.settings.globalReadSettings));
  const setSettings = useSettingsStore((s) => s.setSettings);
  // Skip the disk reload when another mount has already populated the store —
  // re-reading would clobber transient in-memory entries (e.g. OPDS-PSE
  // streamed books) that aren't persisted to disk.
  const [libraryLoaded, setLibraryLoaded] = useState(storeLibraryLoaded);
  // Two independent guards: a load started by one mount must not block the
  // other kind of hydration, and StrictMode's double effect setup must not
  // start the same read twice.
  const isLoadingLibrary = useRef(false);
  const isLoadingSettings = useRef(false);

  useEffect(() => {
    if (storeLibraryLoaded) {
      if (!libraryLoaded) setLibraryLoaded(true);
      return;
    }
    if (isLoadingLibrary.current) return;
    isLoadingLibrary.current = true;
    void (async () => {
      try {
        const appService = await envConfig.getAppService();
        setLibrary(await appService.loadLibraryBooks());
        setLibraryLoaded(true);
      } catch (error) {
        isLoadingLibrary.current = false;
        console.error('[useLibrary] Failed to load library books:', error);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeLibraryLoaded, libraryLoaded]);

  // The library store can already be populated by `upsertBook`/`updateBooks`
  // (e.g. `/book` → "Start reading" in a session that never visited
  // `/library`) while global settings were never read. Hydrating settings is
  // therefore independent of the library snapshot: the reader gates its first
  // render on `settings.globalReadSettings`, so letting the early return above
  // skip this leaves it on a blank page until a full reload.
  useEffect(() => {
    if (hasReadSettings || isLoadingSettings.current) return;
    isLoadingSettings.current = true;
    void (async () => {
      try {
        const appService = await envConfig.getAppService();
        setSettings(await appService.loadSettings());
      } catch (error) {
        isLoadingSettings.current = false;
        console.error('[useLibrary] Failed to load settings:', error);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasReadSettings]);

  return { libraryLoaded };
};
