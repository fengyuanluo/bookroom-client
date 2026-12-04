'use client';

import clsx from 'clsx';
import { useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/hooks/useTheme';
import { useThemeStore } from '@/store/themeStore';
import { useTranslation } from '@/hooks/useTranslation';
import { saveSysSettings } from '@/helpers/settings';
import { getBaseUrl } from '@/services/environment';
import { navigateBackFromProfile, navigateToLibrary } from '@/utils/nav';
import { Toast } from '@/components/Toast';
import ProfileHeader from './components/Header';
import UserInfo from './components/UserInfo';
import AccountActions from './components/AccountActions';
import { DeviceKeysSection } from './components/DeviceKeysSection';
import { SyncPassphraseSection } from './components/SyncPassphraseSection';
import { SyncCategoriesSection } from './components/SyncCategoriesSection';

const ProfileSkeleton = ({ label }: { label: string }) => (
  <div
    className='bg-base-100 flex min-h-dvh w-full flex-col items-center px-6 py-16'
    aria-busy='true'
    aria-label={label}
  >
    <div className='w-full max-w-2xl space-y-8'>
      <div className='flex flex-col items-center gap-5 sm:flex-row'>
        <div className='bg-base-300/70 motion-safe:animate-pulse h-16 w-16 shrink-0 rounded-full sm:h-20 sm:w-20' />
        <div className='flex w-full max-w-xs flex-col items-center gap-2.5 sm:items-start'>
          <div className='bg-base-300/70 motion-safe:animate-pulse h-6 w-40 rounded' />
          <div className='bg-base-300/50 motion-safe:animate-pulse h-4 w-56 rounded' />
        </div>
      </div>
      <div className='flex flex-col gap-3 sm:flex-row'>
        <div className='bg-base-300/60 motion-safe:animate-pulse h-11 w-full rounded-lg sm:w-32' />
        <div className='bg-base-300/60 motion-safe:animate-pulse h-11 w-full rounded-lg sm:w-36' />
      </div>
      <div className='border-base-300 space-y-3 border-t pt-8'>
        <div className='bg-base-300/60 motion-safe:animate-pulse h-5 w-32 rounded' />
        <div className='bg-base-300/40 motion-safe:animate-pulse h-20 w-full rounded-lg' />
      </div>
    </div>
  </div>
);

const ProfilePage = () => {
  const _ = useTranslation();
  const router = useAppRouter();
  const { envConfig, appService } = useEnv();
  const { token, user, logout } = useAuth();
  const { safeAreaInsets, isRoundedWindow } = useThemeStore();
  const searchParams = useSearchParams();
  const [showSyncManager, setShowSyncManager] = useState(
    () => searchParams?.get('section') === 'sync',
  );
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!mounted) return;
    // AuthContext reads the session synchronously from localStorage, so an
    // absent user/token after mount means definitively signed out: redirect
    // immediately instead of blocking behind a 1-second wait.
    if (!user || !token) {
      const redirect = searchParams?.get('redirect') || '/library';
      router.replace(`/auth?redirect=${encodeURIComponent(redirect)}`);
    }
  }, [mounted, user, token, router, searchParams]);

  useTheme({ systemUIVisible: false });

  const handleGoBack = () => {
    if (showSyncManager) {
      setShowSyncManager(false);
    } else {
      navigateBackFromProfile(router, searchParams?.get('redirect'));
    }
  };

  const handleLogout = async () => {
    await logout();
    saveSysSettings(envConfig, 'keepLogin', false);
    navigateToLibrary(router);
  };

  if (!mounted || !user || !token || !appService) {
    return <ProfileSkeleton label={_('Loading profile…')} />;
  }

  const server = getBaseUrl();

  return (
    <div
      className={clsx(
        'bg-base-100 full-height inset-0 min-h-dvh select-none overflow-hidden',
        appService.hasRoundedWindow && isRoundedWindow && 'window-border rounded-window',
      )}
    >
      <div
        className='flex h-full w-full flex-col items-center overflow-y-auto'
        style={{ paddingTop: `${safeAreaInsets?.top || 0}px` }}
      >
        <ProfileHeader onGoBack={handleGoBack} />
        <div className='w-full min-w-60 max-w-2xl px-6 pb-12 pt-14 sm:pt-16'>
          <div className='flex flex-col gap-y-8'>
            <UserInfo user={user} server={server} />
            {showSyncManager ? (
              <div className='border-base-300 flex flex-col gap-y-8 border-t pt-8'>
                <SyncCategoriesSection />
                <SyncPassphraseSection />
              </div>
            ) : (
              <>
                <AccountActions
                  onLogout={handleLogout}
                  onManageSync={() => setShowSyncManager(true)}
                />
                <div className='border-base-300 border-t pt-8'>
                  <DeviceKeysSection server={server} />
                </div>
              </>
            )}
          </div>
        </div>
        <Toast />
      </div>
    </div>
  );
};

export default ProfilePage;
