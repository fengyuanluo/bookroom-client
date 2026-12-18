import { getAPIBaseUrl, isWebAppPlatform } from '@/services/environment';
import { AppService } from '@/types/system';
import { getUserID } from '@/utils/access';
import { fetchWithAuth } from '@/utils/fetch';
import {
  tauriUpload,
  tauriDownload,
  webUpload,
  webDownload,
  INDETERMINATE_PROGRESS,
  ProgressHandler,
  ProgressPayload,
} from '@/utils/transfer';
import { normalizeUploadError } from '@/utils/uploadErrors';

// Resolved per call: the server is chosen at sign-in, after this module loads.
const storageUrl = (route: 'upload' | 'download' | 'delete' | 'list') =>
  `${getAPIBaseUrl()}/storage/${route}`;

export const createProgressHandler = (
  totalFiles: number,
  completedFilesRef: { count: number; completedBytes?: number; totalBytes?: number },
  onProgress?: ProgressHandler,
) => {
  return (progress: ProgressPayload) => {
    if (!onProgress) return;
    const speed = Number.isFinite(progress.transferSpeed) ? progress.transferSpeed : 0;
    if (
      !Number.isFinite(progress.total) ||
      progress.total <= 0 ||
      !Number.isFinite(totalFiles) ||
      totalFiles <= 0
    ) {
      onProgress({
        progress: INDETERMINATE_PROGRESS,
        total: 0,
        transferSpeed: speed,
      });
      return;
    }

    const byteTotal = completedFilesRef.totalBytes;
    const completedBytes = completedFilesRef.completedBytes ?? 0;
    if (typeof byteTotal === 'number' && Number.isFinite(byteTotal) && byteTotal > 0) {
      const currentFileBytes = Math.min(Math.max(0, progress.progress), progress.total);
      onProgress({
        progress: completedBytes + currentFileBytes,
        total: byteTotal,
        transferSpeed: speed,
      });
      return;
    }

    const fileProgress = Math.min(1, Math.max(0, progress.progress / progress.total));
    const overallProgress = Math.min(
      100,
      Math.max(0, ((completedFilesRef.count + fileProgress) / totalFiles) * 100),
    );
    onProgress({
      progress: Number.isFinite(overallProgress) ? overallProgress : 0,
      total: 100,
      transferSpeed: speed,
    });
  };
};

export const uploadFile = async (
  file: File,
  fileFullPath: string,
  onProgress?: ProgressHandler,
  bookHash?: string,
  temp = false,
  media?: string,
) => {
  try {
    const response = await fetchWithAuth(storageUrl('upload'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fileName: file.name,
        fileSize: file.size,
        bookHash,
        temp,
        media,
      }),
    });

    const { uploadUrl, downloadUrl }: { uploadUrl: string; downloadUrl?: string } =
      await response.json();
    if (isWebAppPlatform()) {
      await webUpload(file, uploadUrl, onProgress);
    } else {
      await tauriUpload(uploadUrl, fileFullPath, 'PUT', onProgress);
    }
    return temp || media ? downloadUrl : undefined;
  } catch (error) {
    console.error('File upload failed:', error);
    throw normalizeUploadError(error);
  }
};

// Replica file upload. Reuses the books-style signed-URL path so 1+ GB
// dictionaries bypass the CF Workers body limit (per plan-eng-review §1).
// `cfp` is the cloud file path (key under the user's prefix); it must
// already contain the kind + replica-id prefix from CLOUD_REPLICAS_SUBDIR.
// Filenames are server-validated (see src/libs/replicaSchemas.ts:validateFilename).
export const uploadReplicaFile = async (
  file: File,
  fileFullPath: string,
  cfp: string,
  replicaKind: string,
  replicaId: string,
  onProgress?: ProgressHandler,
) => {
  try {
    const response = await fetchWithAuth(storageUrl('upload'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fileName: cfp,
        fileSize: file.size,
        replicaKind,
        replicaId,
        temp: false,
      }),
    });

    const { uploadUrl }: { uploadUrl: string } = await response.json();
    if (isWebAppPlatform()) {
      await webUpload(file, uploadUrl, onProgress);
    } else {
      await tauriUpload(uploadUrl, fileFullPath, 'PUT', onProgress);
    }
  } catch (error) {
    console.error('Replica file upload failed:', error);
    throw normalizeUploadError(error);
  }
};

export const batchGetDownloadUrls = async (files: { lfp: string; cfp: string }[]) => {
  try {
    const userId = await getUserID();
    if (!userId) {
      throw new Error('Not authenticated');
    }
    const filePaths = files.map((file) => file.cfp);
    const fileKeys = filePaths.map((path) => `${userId}/${path}`);
    const response = await fetchWithAuth(storageUrl('download'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fileKeys }),
    });

    const { downloadUrls } = await response.json();
    return files.map((file) => {
      const fileKey = `${userId}/${file.cfp}`;
      return {
        lfp: file.lfp,
        cfp: file.cfp,
        downloadUrl: downloadUrls[fileKey],
      };
    });
  } catch (error) {
    console.error('Batch get download URLs failed:', error);
    throw new Error('Batch get download URLs failed');
  }
};

type DownloadFileParams = {
  appService: AppService;
  dst: string;
  cfp: string;
  url?: string;
  headers?: Record<string, string>;
  singleThreaded?: boolean;
  skipSslVerification?: boolean;
  onProgress?: ProgressHandler;
  signal?: AbortSignal;
};

export const downloadFile = async ({
  appService,
  dst,
  cfp,
  url,
  headers,
  singleThreaded,
  skipSslVerification,
  onProgress,
  signal,
}: DownloadFileParams) => {
  try {
    if (signal?.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    let downloadUrl = url;
    if (!downloadUrl) {
      const userId = await getUserID();
      if (!userId) {
        throw new Error('Not authenticated');
      }
      const fileKey = `${userId}/${cfp}`;
      const response = await fetchWithAuth(
        `${storageUrl('download')}?fileKey=${encodeURIComponent(fileKey)}`,
        {
          method: 'GET',
          signal,
        },
      );

      const { downloadUrl: url } = await response.json();
      downloadUrl = url;
    }

    if (!downloadUrl) {
      throw new Error('No download URL available');
    }
    if (signal?.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    if (isWebAppPlatform()) {
      const { writeWebStreamToFile } = await import('@/services/webAppService');
      if (typeof writeWebStreamToFile === 'function') {
        const streamed = await writeWebStreamToFile(downloadUrl, dst, onProgress, headers, signal);
        if (streamed) {
          return streamed.headers;
        }
      }
      const { headers: responseHeaders, blob } = await webDownload(
        downloadUrl,
        onProgress,
        headers,
        signal,
      );
      if (signal?.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      await appService.writeFile(dst, 'None', blob);
      return responseHeaders;
    } else {
      const resultHeaders = await tauriDownload(
        downloadUrl,
        dst,
        onProgress,
        headers,
        undefined,
        singleThreaded,
        skipSslVerification,
      );
      if (signal?.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      return resultHeaders;
    }
  } catch (error) {
    console.error(`File '${dst}' download failed:`, error);
    throw error;
  }
};

/** Deletes one stored object by its full key (`<user id>/<path>`). */
export const deleteFileByKey = async (fileKey: string) => {
  await fetchWithAuth(`${storageUrl('delete')}?fileKey=${encodeURIComponent(fileKey)}`, {
    method: 'DELETE',
  });
};

export const deleteFile = async (filePath: string) => {
  try {
    const userId = await getUserID();
    if (!userId) {
      throw new Error('Not authenticated');
    }
    await deleteFileByKey(`${userId}/${filePath}`);
  } catch (error) {
    // Best-effort cloud cleanup: removing the remote copy is non-critical and
    // callers dispatch this without awaiting, so throwing here would surface as
    // an unhandled promise rejection. Log and swallow instead.
    console.warn('File deletion failed:', error);
  }
};

export interface FileRecord {
  file_key: string;
  file_size: number;
  book_hash: string | null;
  replica_kind: string | null;
  replica_id: string | null;
  created_at: string;
  updated_at: string | null;
}

export interface ListFilesParams {
  page?: number;
  pageSize?: number;
  sortBy?: 'created_at' | 'updated_at' | 'file_size' | 'file_key';
  sortOrder?: 'asc' | 'desc';
  bookHash?: string;
  search?: string;
}

interface ListFilesResponse {
  files: FileRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export const listFiles = async (params?: ListFilesParams): Promise<ListFilesResponse> => {
  try {
    const queryParams = new URLSearchParams();

    if (params?.page) queryParams.set('page', params.page.toString());
    if (params?.pageSize) queryParams.set('pageSize', params.pageSize.toString());
    if (params?.sortBy) queryParams.set('sortBy', params.sortBy);
    if (params?.sortOrder) queryParams.set('sortOrder', params.sortOrder);
    if (params?.bookHash) queryParams.set('bookHash', params.bookHash);
    if (params?.search) queryParams.set('search', params.search);

    const url = queryParams.toString()
      ? `${storageUrl('list')}?${queryParams.toString()}`
      : storageUrl('list');

    const response = await fetchWithAuth(url, {
      method: 'GET',
    });

    return await response.json();
  } catch (error) {
    console.error('List files failed:', error);
    throw new Error('List files failed');
  }
};

// Every file a listing matches, one page of the route's largest size at a time.
// Sorted by key, which is unique, so no row moves between pages as they load.
export const listAllFiles = async (
  params: Pick<ListFilesParams, 'bookHash' | 'search'>,
): Promise<FileRecord[]> => {
  const files = new Map<string, FileRecord>();
  for (let page = 1, totalPages = 1; page <= totalPages; page++) {
    const result = await listFiles({
      ...params,
      page,
      pageSize: 1000,
      sortBy: 'file_key',
      sortOrder: 'asc',
    });
    // Each page also carries the rest of its books' files; keep each file once.
    for (const file of result.files ?? []) files.set(file.file_key, file);
    totalPages = result.totalPages ?? 0;
  }
  return [...files.values()];
};
