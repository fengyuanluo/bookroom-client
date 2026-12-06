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
  scrollerScrolledDeep: boolean;
  pendingRerankCount: number;
  rerankNonce: number;
  setWorks: (works: AggregatedSearchWork[]) => void;
  clearWorks: () => void;
  setPrecisionSearch: (enabled: boolean) => void;
  togglePrecisionSearch: () => void;
  setSearchActive: (active: boolean) => void;
  setScrollerScrolledDeep: (deep: boolean) => void;
  setPendingRerankCount: (count: number) => void;
  requestImmediateRerank: () => void;
}

export const useSearchWorksStore = create<SearchWorksStoreState>((set) => ({
  worksByKey: new Map(),
  precisionSearch: readStoredPrecisionSearch(),
  searchActive: false,
  scrollerScrolledDeep: false,
  pendingRerankCount: 0,
  rerankNonce: 0,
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
  setScrollerScrolledDeep: (deep) =>
    set((state) => (state.scrollerScrolledDeep === deep ? state : { scrollerScrolledDeep: deep })),
  setPendingRerankCount: (count) =>
    set((state) => (state.pendingRerankCount === count ? state : { pendingRerankCount: count })),
  requestImmediateRerank: () =>
    set((state) => ({
      rerankNonce: state.rerankNonce + 1,
      pendingRerankCount: 0,
      scrollerScrolledDeep: false,
    })),
}));
