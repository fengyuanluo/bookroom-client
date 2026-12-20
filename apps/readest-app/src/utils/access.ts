import { getSession, getValidAccessToken } from '@/services/bookroom/session';

/** The BookRoom access token for API calls, refreshed when about to expire. */
export const getAccessToken = async (): Promise<string | null> => getValidAccessToken();

/** The signed-in BookRoom user's id; cloud storage keys are prefixed with it. */
export const getUserID = async (): Promise<string | null> => getSession()?.user.id ?? null;

/** BookRoom deployments are always self-hosted instances. */
export const isSelfHosted = (): boolean => true;

/** Offline Audiobookshelf downloads are unconditionally allowed in BookRoom. */
export const ABS_OFFLINE_REQUIRES_PREMIUM = false;
export const isAbsOfflineInPlan = (_plan?: string, _customizationPurchased?: boolean): boolean =>
  true;
export const isAbsOfflineAllowed = (_plan?: string, _customizationPurchased?: boolean): boolean =>
  true;

/** Offline TTS audio pack caching is unconditionally allowed in BookRoom. */
export const TTS_CACHE_REQUIRES_PREMIUM = false;
export const isTTSCacheInPlan = (_plan?: string, _customizationPurchased?: boolean): boolean =>
  true;
export const isTTSCacheAllowed = (_plan?: string, _customizationPurchased?: boolean): boolean =>
  true;
