export interface LazyModuleLoader<T> {
  getCached: () => T | null;
  load: () => Promise<T>;
}

/** Cache and deduplicate dynamic module imports with a synchronous fast path once loaded. */
export const createLazyModule = <T>(importer: () => Promise<T>): LazyModuleLoader<T> => {
  let cached: T | null = null;
  let inflight: Promise<T> | null = null;

  const load = (): Promise<T> => {
    if (cached) return Promise.resolve(cached);
    inflight ??= importer()
      .then((mod) => {
        cached = mod;
        return mod;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  return {
    getCached: () => cached,
    load,
  };
};
