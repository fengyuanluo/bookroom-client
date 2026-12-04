'use client';

import React from 'react';
import { BOOKROOM_SOURCE_URL } from '@/services/constants';

interface PageFooterProps {
  tagline: string;
}

export const PageFooter: React.FC<PageFooterProps> = ({ tagline }) => (
  <footer className='text-base-content/70 mt-6 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-center text-xs'>
    <a
      href={BOOKROOM_SOURCE_URL}
      className='hover:text-base-content focus-visible:ring-base-content/30 rounded-xs font-medium transition-colors duration-200 focus-visible:outline-hidden focus-visible:ring-2'
      target='_blank'
      rel='noopener noreferrer'
    >
      BookRoom
    </a>
    <span aria-hidden='true' className='bg-base-content/30 h-3 w-px' />
    <span>{tagline}</span>
  </footer>
);
