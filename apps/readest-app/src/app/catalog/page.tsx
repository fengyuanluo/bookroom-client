'use client';

import { Suspense, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import OPDSBrowser from '@/app/opds/OPDSBrowser';

function CatalogPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const protocol = searchParams?.get('protocol');

  useEffect(() => {
    if (protocol === 'bookroom') {
      router.replace('/discover');
    }
  }, [protocol, router]);

  if (protocol === 'bookroom') {
    return <div className='bg-base-100 h-dvh' />;
  }

  return <OPDSBrowser />;
}

export default function CatalogPage() {
  return (
    <Suspense fallback={<div className='bg-base-100 h-dvh' />}>
      <CatalogPageContent />
    </Suspense>
  );
}
