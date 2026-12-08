import { create } from 'zustand';
import type { AggregatedSearchWork } from '@/services/search/types';

export const SEARCH_PRECISION_STORAGE_KEY = 'bookroom:searchPrecision';

const readStoredPrecisionSearch = (): boolean => {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    const raw = window.localStorage.getItem(SEARCH_PRECISION_STORAGE_KEY);
    return raw !== 'false';
  } catch {
    return true;
  }
};

const writeStoredPrecisionSearch = (enabled: boolean): void => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(SEARCH_PRECISION_STORAGE_KEY, enabled ? 'true' : 'false');
    }
  } catch {}
};

interface SearchWorksStoreState {
  worksByKey: Map<string, AggregatedSearchWork>;
  precisionSearch: boolean;
  searchActive: boolean;
  setWorks: (works: AggregatedSearchWork[]) => void;
  clearWorks: () => void;
  setPrecisionSearch: (enabled: boolean) => void;
  togglePrecisionSearch: () => void;
  setSearchActive: (active: boolean) => void;
}

export const useSearchWorksStore = create<SearchWorksStoreState>((set) => ({
  worksByKey: new Map(),
  precisionSearch: readStoredPrecisionSearch(),
  searchActive: false,
  setWorks: (works) => {
    const next = new Map<string, AggregatedSearchWork>();
    for (const w of works) {
      next.set(w.workKey, w);
    }
    set({ worksByKey: next });
  },
  clearWorks: () => set({ worksByKey: new Map() }),
  setPrecisionSearch: (enabled) => {
    writeStoredPrecisionSearch(enabled);
    set({ precisionSearch: enabled });
  },
  togglePrecisionSearch: () =>
    set((state) => {
      const next = !state.precisionSearch;
      writeStoredPrecisionSearch(next);
      return { precisionSearch: next };
    }),
  setSearchActive: (active) =>
    set((state) => (state.searchActive === active ? state : { searchActive: active })),
}));
