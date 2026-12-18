'use client';

// Ported from 阅读Sigma (legado-E) `res/layout/dialog_check_source_config.xml`,
// `ui/config/CheckSourceConfig.kt` and `model/CheckSource.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): the search keyword prompt of
// `BookSourceActivity.checkSource()` merged with the check settings (timeout + check items,
// Legado defaults, kept locally). Checks never write into source comments here.

import React, { useState } from 'react';
import Dialog from '@/components/Dialog';
import { useTranslation } from '@/hooks/useTranslation';
import type { LegadoSourceCheckRequest } from '@/services/bookroom/discoverApi';

export type CheckSourceConfig = Omit<LegadoSourceCheckRequest, 'ids'>;

const STORAGE_KEY = 'bookroom:legado:checkSource';

const DEFAULT_CONFIG: CheckSourceConfig = {
  keyword: '我的',
  timeoutSeconds: 180,
  checkDomain: false,
  checkSearch: true,
  checkDiscovery: true,
  checkInfo: true,
  checkCategory: true,
  checkContent: true,
  mode: 'deep',
};

const MIN_TIMEOUT_SECONDS = 5;
const MAX_TIMEOUT_SECONDS = 600;

function clampTimeoutSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CONFIG.timeoutSeconds;
  return Math.min(MAX_TIMEOUT_SECONDS, Math.max(MIN_TIMEOUT_SECONDS, Math.round(value)));
}

function loadCheckSourceConfig(): CheckSourceConfig {
  if (typeof window === 'undefined') return DEFAULT_CONFIG;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<CheckSourceConfig> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_CONFIG;
    return {
      keyword:
        typeof parsed.keyword === 'string' && parsed.keyword.trim()
          ? parsed.keyword
          : DEFAULT_CONFIG.keyword,
      timeoutSeconds: clampTimeoutSeconds(parsed.timeoutSeconds),
      checkDomain:
        typeof parsed.checkDomain === 'boolean' ? parsed.checkDomain : DEFAULT_CONFIG.checkDomain,
      checkSearch:
        typeof parsed.checkSearch === 'boolean' ? parsed.checkSearch : DEFAULT_CONFIG.checkSearch,
      checkDiscovery:
        typeof parsed.checkDiscovery === 'boolean'
          ? parsed.checkDiscovery
          : DEFAULT_CONFIG.checkDiscovery,
      checkInfo:
        typeof parsed.checkInfo === 'boolean' ? parsed.checkInfo : DEFAULT_CONFIG.checkInfo,
      checkCategory:
        typeof parsed.checkCategory === 'boolean'
          ? parsed.checkCategory
          : DEFAULT_CONFIG.checkCategory,
      checkContent:
        typeof parsed.checkContent === 'boolean'
          ? parsed.checkContent
          : DEFAULT_CONFIG.checkContent,
      mode:
        parsed.mode === 'deep' || parsed.mode === 'quick' || parsed.mode === 'search_only'
          ? parsed.mode
          : DEFAULT_CONFIG.mode,
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

type CheckItem =
  | 'checkDomain'
  | 'checkSearch'
  | 'checkDiscovery'
  | 'checkInfo'
  | 'checkCategory'
  | 'checkContent';

/** Legado `CheckSourceConfig` dependencies: search or discovery must stay on; content needs TOC needs info. */
function applyCheckItem(
  config: CheckSourceConfig,
  key: CheckItem,
  value: boolean,
): CheckSourceConfig {
  const next = { ...config, [key]: value };
  if (!next.checkSearch && !next.checkDiscovery) {
    if (key === 'checkSearch') next.checkDiscovery = true;
    else next.checkSearch = true;
  }
  if (!next.checkInfo) {
    next.checkCategory = false;
    next.checkContent = false;
  }
  if (!next.checkCategory) next.checkContent = false;
  return next;
}

interface CheckSourceConfigDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onStart: (config: CheckSourceConfig) => void;
}

const CheckSourceConfigDialog: React.FC<CheckSourceConfigDialogProps> = ({
  isOpen,
  onClose,
  onStart,
}) => {
  const _ = useTranslation();
  const [config, setConfig] = useState<CheckSourceConfig>(loadCheckSourceConfig);
  const [timeoutText, setTimeoutText] = useState(() => String(config.timeoutSeconds));

  const items: Array<[CheckItem, string, boolean]> = [
    ['checkDomain', _('Domain'), false],
    ['checkSearch', _('Search'), false],
    ['checkDiscovery', _('Discovery'), false],
    ['checkInfo', _('Information'), false],
    ['checkCategory', _('Chapters'), !config.checkInfo],
    ['checkContent', _('Content'), !config.checkCategory],
  ];

  const parsedTimeout = Number.parseInt(timeoutText, 10);
  const valid =
    Number.isFinite(parsedTimeout) &&
    parsedTimeout >= MIN_TIMEOUT_SECONDS &&
    parsedTimeout <= MAX_TIMEOUT_SECONDS;

  const handleOk = () => {
    if (!valid) return;
    const clamped = clampTimeoutSeconds(parsedTimeout);
    const next = {
      ...config,
      keyword: config.keyword.trim() || DEFAULT_CONFIG.keyword,
      timeoutSeconds: clamped,
    };
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {}
    setConfig(next);
    onStart(next);
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={_('Check book sources')}
      boxClassName='sm:w-[440px]! sm:max-w-[440px]! sm:h-auto! sm:max-h-[85vh]!'
    >
      <div className='flex flex-col gap-3 pt-2 pb-5'>
        <label className='flex flex-col gap-1 text-sm'>
          <span>{_('Search book name/author')}</span>
          <input
            type='text'
            value={config.keyword}
            onChange={(e) => setConfig((c) => ({ ...c, keyword: e.target.value }))}
            className='input input-sm input-bordered w-full'
          />
        </label>
        <div className='text-base-content/70 pt-1 text-xs font-medium'>{_('Check setting')}</div>
        <div className='bg-info/10 border-info/30 rounded-lg border px-3 py-2 text-xs leading-relaxed break-words whitespace-normal'>
          {_(
            'Failed checks tag the source in its group ({{tags}}). You can clear these tags later from the selection menu.',
            {
              tags: [_('Search failed'), _('Discovery failed'), _('Check timed out')].join(' / '),
            },
          )}
        </div>
        <label className='flex flex-col gap-1 text-sm'>
          <span>{_('Single book source check timeout (seconds)')}</span>
          <input
            type='text'
            inputMode='numeric'
            value={timeoutText}
            onChange={(e) => setTimeoutText(e.target.value.replace(/\D/g, ''))}
            className='input input-sm input-bordered w-full'
          />
        </label>
        <div className='text-sm'>{_('Checks to run')}</div>
        <div className='flex flex-wrap gap-x-4 gap-y-2'>
          {items.map(([key, label, disabled]) => (
            <label key={key} className='flex cursor-pointer items-center gap-2 text-sm'>
              <input
                type='checkbox'
                className='checkbox checkbox-sm'
                checked={config[key]}
                disabled={disabled}
                onChange={(e) => setConfig((c) => applyCheckItem(c, key, e.target.checked))}
              />
              {label}
            </label>
          ))}
        </div>
        <div className='border-base-200 bg-base-100 sticky bottom-0 z-10 -mx-6 mt-1 flex justify-end gap-2 border-t px-6 py-4'>
          <button type='button' className='btn btn-ghost btn-sm' onClick={onClose}>
            {_('Cancel')}
          </button>
          <button
            type='button'
            className='btn btn-primary btn-sm'
            disabled={!valid}
            onClick={handleOk}
          >
            {_('OK')}
          </button>
        </div>
      </div>
    </Dialog>
  );
};

export default CheckSourceConfigDialog;
