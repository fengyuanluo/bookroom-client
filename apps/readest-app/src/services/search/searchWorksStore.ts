import { create } from 'zustand';
import type { AggregatedSearchWork } from '@/services/search/types';

interface SearchWorksStoreState {
  worksByKey: Map<string, AggregatedSearchWork>;
  setWorks: (works: AggregatedSearchWork[]) => void;
  clearWorks: () => void;
}

export const useSearchWorksStore = create<SearchWorksStoreState>((set) => ({
  worksByKey: new Map(),
  setWorks: (works) => {
    const next = new Map<string, AggregatedSearchWork>();
    for (const w of works) {
      next.set(w.workKey, w);
    }
    set({ worksByKey: next });
  },
  clearWorks: () => set({ worksByKey: new Map() }),
}));
