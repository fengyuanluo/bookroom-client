import { useCallback } from 'react';
import { transferManager } from '@/services/transferManager';
import { isAbsOfflineAllowed } from '@/utils/access';
import type { Book } from '@/types/book';

/**
 * "Download for Offline" on an Audiobookshelf book (#6256).
 * BookRoom is self-hosted and lifts commercial plan gates, so offline
 * downloads are unconditionally allowed.
 */
export const useAbsOfflineDownload = () => {
  const entitled = isAbsOfflineAllowed();
  const offlinePremiumLabel: string | undefined = undefined;

  const handleBooksOfflineDownload = useCallback(
    (books: Book[]) => {
      if (!entitled) return;
      for (const book of books) transferManager.queueAbsOfflineDownload(book, 1);
    },
    [entitled],
  );
  const handleBookOfflineDownload = useCallback(
    (book: Book) => handleBooksOfflineDownload([book]),
    [handleBooksOfflineDownload],
  );

  return { handleBookOfflineDownload, handleBooksOfflineDownload, offlinePremiumLabel };
};
