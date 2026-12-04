'use client';

import Image from 'next/image';
import { useTheme } from '@/hooks/useTheme';
import { useTranslation } from '@/hooks/useTranslation';

export default function Offline() {
  const _ = useTranslation();
  useTheme({ systemUIVisible: false });

  return (
    <main className='bg-base-100 text-base-content flex min-h-dvh flex-col items-center justify-center px-6 py-12 text-center'>
      <div className='flex w-full max-w-sm flex-col items-center'>
        <div className='mb-5'>
          <Image
            src='/icon.png'
            alt=''
            width={80}
            height={80}
            className='eink-bordered h-20 w-20 rounded-xl'
          />
        </div>

        <h1 className='text-base-content text-2xl font-semibold tracking-tight'>
          {_("You're offline")}
        </h1>

        <p className='text-base-content/70 mt-3 text-sm leading-relaxed'>
          {_(
            'Check your network connection and try again, or open your library to read books cached on this device.',
          )}
        </p>

        <div className='mt-8 flex w-full flex-col gap-3'>
          <button
            type='button'
            onClick={() => window.location.reload()}
            className='btn btn-primary w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
          >
            {_('Retry')}
          </button>
          <a
            href='/library'
            className='btn btn-outline eink-bordered w-full rounded-lg transition-colors duration-200 active:scale-[0.99]'
          >
            {_('Go to Library')}
          </a>
        </div>
      </div>
    </main>
  );
}
