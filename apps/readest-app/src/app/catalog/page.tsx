'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import OPDSBrowser from '@/app/opds/OPDSBrowser';
import BookRoomCatalogBrowser from '@/app/opds/components/BookRoomCatalogBrowser';

function CatalogPageContent() {
  const searchParams = useSearchParams();
  const protocol = searchParams?.get('protocol');

  if (protocol === 'bookroom') {
    return <BookRoomCatalogBrowser />;
  }

  return <OPDSBrowser />;
}

// Unified catalog browser at /catalog: BookRoom primary/external search sources
// when `?protocol=bookroom`, and OPDS feeds otherwise.
export default function CatalogPage() {
  return (
    <Suspense fallback={<div className='bg-base-100 h-dvh' />}>
      <CatalogPageContent />
    </Suspense>
  );
}
