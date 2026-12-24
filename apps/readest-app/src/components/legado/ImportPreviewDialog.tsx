'use client';

// Interaction model ported from 阅读Sigma (legado-E)
// `ui/association/ImportBookSourceDialog.kt` / `ImportReplaceRuleDialog.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0): every parsed entry is listed with a
// checkbox and a 新增 / 更新 / 已有 state, new + updated entries are preselected, and the
// toolbar menu carries custom group, select-new / select-update and keep-name / keep-group /
// keep-enabled / show-comment toggles. Tapping a row only toggles it (no code editor).

import clsx from 'clsx';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MdExpandLess, MdExpandMore, MdMoreVert } from 'react-icons/md';
import Dialog from '@/components/Dialog';
import Dropdown from '@/components/Dropdown';
import Menu from '@/components/Menu';
import MenuItem from '@/components/MenuItem';
import { useTranslation } from '@/hooks/useTranslation';
import {
  commitLegadoSourceImport,
  commitReplaceRuleImport,
  previewLegadoSourceImport,
  previewReplaceRuleImport,
  type LegadoImportStatus,
  type LegadoReplaceRule,
  type LegadoSkippedImport,
  type LegadoSourceRecord,
} from '@/services/bookroom/discoverApi';
import { friendlyErrorMessage } from '@/services/bookroom/friendlyError';

export type ImportKind = 'source' | 'replaceRule';
type InputMode = 'text' | 'file' | 'url';

interface PreviewRow {
  status: LegadoImportStatus;
  name: string;
  group: string;
  comment: string;
  payload: LegadoSourceRecord | LegadoReplaceRule;
}

interface ImportPreviewDialogProps {
  kind: ImportKind;
  isOpen: boolean;
  /** Prefill (e.g. a URL chosen from a menu) and jump straight to preview. */
  initialUrl?: string;
  /** Input tab to open on (Legado's separate "Import local" / "Import online" entries). */
  initialMode?: InputMode;
  onClose: () => void;
  onImported: (imported: number) => void;
}

const PREF_PREFIX = 'bookroom:legado:import:';
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;
const PREVIEW_PAGE_SIZE = 100;
const GROUP_DELIMITER_RE = /[,;，；]/;

function exceedsMaxImportBytes(str: string): boolean {
  if (str.length > MAX_IMPORT_BYTES) return true;
  if (str.length * 3 <= MAX_IMPORT_BYTES) return false;
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
    if (bytes > MAX_IMPORT_BYTES) return true;
  }
  return false;
}
const readPref = (key: string) => {
  try {
    return (
      typeof window !== 'undefined' && window.localStorage.getItem(PREF_PREFIX + key) === 'true'
    );
  } catch {
    return false;
  }
};
const writePref = (key: string, value: boolean) => {
  try {
    if (typeof window !== 'undefined')
      window.localStorage.setItem(PREF_PREFIX + key, String(value));
  } catch {}
};

const ImportPreviewDialog: React.FC<ImportPreviewDialogProps> = ({
  kind,
  isOpen,
  initialUrl,
  initialMode,
  onClose,
  onImported,
}) => {
  const _ = useTranslation();
  const isSource = kind === 'source';
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const [mode, setMode] = useState<InputMode>(initialMode ?? (initialUrl ? 'url' : 'text'));
  const [text, setText] = useState('');
  const [url, setUrl] = useState(initialUrl ?? '');
  const [fileName, setFileName] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [commitErrors, setCommitErrors] = useState<string[] | null>(null);

  const [rows, setRows] = useState<PreviewRow[] | null>(null);
  const [visibleCount, setVisibleCount] = useState(PREVIEW_PAGE_SIZE);
  const [selected, setSelected] = useState<boolean[]>([]);
  const [skipped, setSkipped] = useState<LegadoSkippedImport[]>([]);
  const [showSkipped, setShowSkipped] = useState(false);
  const [expandedComment, setExpandedComment] = useState<number | null>(null);

  const [keepName, setKeepName] = useState(() => readPref('keepName'));
  const [keepGroup, setKeepGroup] = useState(() => readPref('keepGroup'));
  const [keepEnabled, setKeepEnabled] = useState(() => readPref('keepEnabled'));
  const [showComment, setShowComment] = useState(() => readPref('showComment'));
  const [customGroup, setCustomGroup] = useState('');
  const [appendGroup, setAppendGroup] = useState(false);
  const [groupPrompt, setGroupPrompt] = useState<{ name: string; append: boolean } | null>(null);
  const [groupPromptError, setGroupPromptError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      fileSeqRef.current += 1;
      previewSeqRef.current += 1;
      setLoading(false);
    }
  }, [isOpen]);

  const reset = useCallback(() => {
    fileSeqRef.current += 1;
    previewSeqRef.current += 1;
    setLoading(false);
    setRows(null);
    setVisibleCount(PREVIEW_PAGE_SIZE);
    setSelected([]);
    setSkipped([]);
    setShowSkipped(false);
    setError(null);
    setCommitErrors(null);
    setText('');
    setUrl('');
    setFileName('');
    setCustomGroup('');
    setAppendGroup(false);
    setGroupPrompt(null);
    setGroupPromptError(null);
  }, []);

  const close = () => {
    reset();
    onClose();
  };

  const runPreview = async (req: { text?: string; url?: string }) => {
    const seq = ++previewSeqRef.current;
    setLoading(true);
    setError(null);
    setCommitErrors(null);
    try {
      if (isSource) {
        const res = await previewLegadoSourceImport(req);
        if (seq !== previewSeqRef.current || !isOpenRef.current) return;
        const next = res.items.map<PreviewRow>((it) => ({
          status: it.status,
          name: it.source.bookSourceName ?? '',
          group: it.source.bookSourceGroup ?? '',
          comment: it.source.bookSourceComment ?? '',
          payload: it.source,
        }));
        setRows(next);
        setVisibleCount(PREVIEW_PAGE_SIZE);
        setSelected(next.map((r) => r.status !== 'existing'));
        setSkipped(res.skipped ?? []);
      } else {
        const res = await previewReplaceRuleImport(req);
        if (seq !== previewSeqRef.current || !isOpenRef.current) return;
        const next = res.items.map<PreviewRow>((it) => ({
          status: it.status,
          name: it.rule.name ?? '',
          group: it.rule.group ?? '',
          comment: '',
          payload: it.rule,
        }));
        setRows(next);
        setVisibleCount(PREVIEW_PAGE_SIZE);
        setSelected(next.map((r) => r.status !== 'existing'));
        setSkipped(res.skipped ?? []);
      }
    } catch (err) {
      if (seq === previewSeqRef.current && isOpenRef.current) {
        setError(friendlyErrorMessage(_, err));
      }
    } finally {
      if (seq === previewSeqRef.current) {
        setLoading(false);
      }
    }
  };

  const handleParse = () => {
    if (mode === 'url') {
      if (url.trim()) void runPreview({ url: url.trim() });
    } else if (text.trim()) {
      if (exceedsMaxImportBytes(text)) {
        setError(_('Import content exceeds maximum allowed size (16 MB)'));
        return;
      }
      void runPreview({ text });
    }
  };

  const handleFile = async (file: File | undefined) => {
    const seq = ++fileSeqRef.current;
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      setError(_('Import content exceeds maximum allowed size (16 MB)'));
      setFileName('');
      setText('');
      return;
    }
    setError(null);
    setFileName(file.name);
    setText('');
    try {
      const content = await file.text();
      if (seq !== fileSeqRef.current || !isOpenRef.current) return;
      if (exceedsMaxImportBytes(content)) {
        setError(_('Import content exceeds maximum allowed size (16 MB)'));
        setText('');
        return;
      }
      setText(content);
    } catch (err) {
      if (seq === fileSeqRef.current && isOpenRef.current) {
        setError(friendlyErrorMessage(_, err));
      }
    }
  };

  const selectedCount = selected.filter(Boolean).length;
  const total = rows?.length ?? 0;
  const allSelected = total > 0 && selectedCount === total;

  const toggleWhere = (status: LegadoImportStatus) => {
    if (!rows) return;
    const indexes = rows.flatMap((r, i) => (r.status === status ? [i] : []));
    const allOn = indexes.every((i) => selected[i]);
    setSelected((prev) => prev.map((v, i) => (indexes.includes(i) ? !allOn : v)));
  };

  const handleImport = async () => {
    if (!rows || loading) return;
    const picked = rows.filter((_r, i) => selected[i]).map((r) => r.payload);
    if (picked.length === 0) return;
    const seq = ++previewSeqRef.current;
    setLoading(true);
    setError(null);
    setCommitErrors(null);
    try {
      const group = customGroup.trim() || undefined;
      const res = isSource
        ? await commitLegadoSourceImport({
            sources: picked as LegadoSourceRecord[],
            customGroup: group,
            appendGroup,
            keepName,
            keepGroup,
            keepEnabled,
          })
        : await commitReplaceRuleImport({
            rules: picked as LegadoReplaceRule[],
            customGroup: group,
            appendGroup,
          });
      if (seq !== previewSeqRef.current || !isOpenRef.current) return;
      const failed = res.failed ?? 0;
      if (failed > 0) {
        if (res.imported > 0) {
          onImported(res.imported);
        }
        const details = (res.errors ?? [])
          .slice(0, 5)
          .map((e) => `#${e.index + 1}: ${String(e.error ?? '').slice(0, 120)}`);
        setError(
          _('Imported {{imported}}, failed {{failed}}', {
            imported: res.imported,
            failed,
          }),
        );
        setCommitErrors(details);
        return;
      }
      onImported(res.imported);
      close();
    } catch (err) {
      if (seq === previewSeqRef.current && isOpenRef.current) {
        setError(friendlyErrorMessage(_, err));
      }
    } finally {
      if (seq === previewSeqRef.current) {
        setLoading(false);
      }
    }
  };

  const groupMenuLabel = useMemo(() => {
    const g = customGroup.trim();
    if (!g) return _('Custom source grouping');
    return `${appendGroup ? '+' : ''}${_('Group: {{name}}', { name: g })}`;
  }, [customGroup, appendGroup, _]);

  const toggles = (
    <Menu className='dropdown-content w-60'>
      <MenuItem
        label={groupMenuLabel}
        onClick={() => {
          setGroupPromptError(null);
          setGroupPrompt({ name: customGroup, append: appendGroup });
        }}
      />
      <MenuItem label={_('Select new source')} onClick={() => toggleWhere('new')} />
      <MenuItem label={_('Select update source')} onClick={() => toggleWhere('update')} />
      {isSource && (
        <>
          <MenuItem
            label={_('Keep the original name')}
            toggled={keepName}
            onClick={() => {
              setKeepName(!keepName);
              writePref('keepName', !keepName);
            }}
          />
          <MenuItem
            label={_('Keep group')}
            toggled={keepGroup}
            onClick={() => {
              setKeepGroup(!keepGroup);
              writePref('keepGroup', !keepGroup);
            }}
          />
          <MenuItem
            label={_('Retain Enabled Status')}
            toggled={keepEnabled}
            onClick={() => {
              setKeepEnabled(!keepEnabled);
              writePref('keepEnabled', !keepEnabled);
            }}
          />
          <MenuItem
            label={_('Show source comments')}
            toggled={showComment}
            onClick={() => {
              setShowComment(!showComment);
              writePref('showComment', !showComment);
            }}
          />
        </>
      )}
    </Menu>
  );

  const title = isSource ? _('Import book sources') : _('Import replace rules');

  return (
    <Dialog
      isOpen={isOpen}
      onClose={close}
      suspended={groupPrompt !== null}
      title={title}
      boxClassName='sm:w-[560px]! sm:max-w-[560px]! sm:h-auto! sm:max-h-[85vh]!'
    >
      <div className='flex min-h-0 flex-col gap-3 pt-2 pb-5'>
        {!rows ? (
          <>
            <div role='tablist' className='tabs tabs-boxed tabs-sm w-fit'>
              {(
                [
                  ['text', _('Paste')],
                  ['file', _('Import local')],
                  ['url', _('Import online')],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type='button'
                  role='tab'
                  aria-selected={mode === id}
                  className={clsx('tab', mode === id && 'tab-active')}
                  onClick={() => setMode(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            {mode === 'text' && (
              <textarea
                rows={8}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={_('Paste the content you want to import')}
                className='textarea textarea-bordered w-full text-sm'
              />
            )}
            {mode === 'file' && (
              <div className='flex items-center gap-2'>
                <input
                  ref={fileInputRef}
                  type='file'
                  accept='.json,.txt,application/json,text/plain'
                  className='hidden'
                  onChange={(e) => void handleFile(e.target.files?.[0])}
                />
                <button
                  type='button'
                  className='btn btn-outline btn-sm'
                  onClick={() => fileInputRef.current?.click()}
                >
                  {_('Choose file')}
                </button>
                <span className='text-base-content/60 truncate text-sm'>
                  {fileName || _('No file selected')}
                </span>
              </div>
            )}
            {mode === 'url' && (
              <input
                type='url'
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder='https://'
                className='input input-sm input-bordered w-full'
              />
            )}
            {error && <div className='text-error text-sm'>{error}</div>}
            <div className='flex justify-end gap-2'>
              <button type='button' className='btn btn-ghost btn-sm' onClick={close}>
                {_('Cancel')}
              </button>
              <button
                type='button'
                className='btn btn-primary btn-sm'
                disabled={loading || (mode === 'url' ? !url.trim() : !text.trim())}
                onClick={handleParse}
              >
                {loading ? <span className='loading loading-spinner loading-xs' /> : _('OK')}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className='flex flex-wrap items-center justify-between gap-2'>
              <span className='text-base-content/70 text-sm'>
                {total === 1
                  ? _('{{count}} entry', { count: total })
                  : _('{{count}} entries', { count: total })}
              </span>
              <Dropdown
                label={_('More')}
                className='dropdown-bottom dropdown-end'
                buttonClassName='btn btn-ghost btn-sm btn-circle'
                toggleButton={<MdMoreVert className='h-5 w-5' />}
              >
                {toggles}
              </Dropdown>
            </div>

            {skipped.length > 0 && (
              <div className='bg-base-200/70 rounded-lg px-3 py-2 text-sm'>
                <button
                  type='button'
                  className='flex w-full items-center justify-between gap-2 text-left'
                  onClick={() => setShowSkipped((v) => !v)}
                  aria-expanded={showSkipped}
                >
                  <span>
                    {isSource
                      ? skipped.length === 1
                        ? _('Skipped {{count}} unsupported book source', { count: skipped.length })
                        : _('Skipped {{count}} unsupported book sources', { count: skipped.length })
                      : skipped.length === 1
                        ? _('Skipped {{count}} invalid entry', { count: skipped.length })
                        : _('Skipped {{count}} invalid entries', { count: skipped.length })}
                  </span>
                  {showSkipped ? <MdExpandLess /> : <MdExpandMore />}
                </button>
                {showSkipped && (
                  <ul className='mt-2 max-h-40 space-y-1 overflow-y-auto'>
                    {skipped.map((s) => (
                      <li key={s.index} className='flex justify-between gap-3 text-xs'>
                        <span className='truncate'>{s.name || `#${s.index + 1}`}</span>
                        <span className='text-base-content/60 shrink-0'>
                          {s.reason === 'unsupportedType'
                            ? _('Audio, image and video sources are not supported')
                            : s.reason === 'requiresBrowser'
                              ? _('Requires a web browser to run')
                              : _('Wrong format')}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <ul className='divide-base-200 border-base-200 max-h-[50vh] divide-y overflow-y-auto rounded-lg border'>
              {rows.length === 0 && (
                <li className='text-base-content/50 p-6 text-center text-sm'>
                  {_('Nothing to import')}
                </li>
              )}
              {rows.slice(0, visibleCount).map((row, i) => (
                <li key={`${row.name}-${i}`}>
                  <div
                    role='checkbox'
                    aria-checked={Boolean(selected[i])}
                    tabIndex={0}
                    onClick={() => setSelected((prev) => prev.map((v, j) => (j === i ? !v : v)))}
                    onKeyDown={(e) => {
                      if (e.key === ' ' || e.key === 'Enter') {
                        e.preventDefault();
                        setSelected((prev) => prev.map((v, j) => (j === i ? !v : v)));
                      }
                    }}
                    className='hover:bg-base-200/50 flex cursor-pointer items-center gap-3 px-3 py-2'
                  >
                    <input
                      type='checkbox'
                      readOnly
                      tabIndex={-1}
                      checked={Boolean(selected[i])}
                      className='checkbox checkbox-sm'
                    />
                    <span className='min-w-0 flex-1 truncate text-sm'>
                      {!isSource && row.group ? `${row.name}(${row.group})` : row.name}
                    </span>
                    <span
                      className={clsx(
                        'shrink-0 text-xs',
                        row.status === 'new' && 'text-success',
                        row.status === 'update' && 'text-warning',
                        row.status === 'existing' && 'text-base-content/50',
                      )}
                    >
                      {row.status === 'new'
                        ? _('New')
                        : row.status === 'update'
                          ? _('Update')
                          : _('Existing')}
                    </span>
                  </div>
                  {isSource && showComment && row.comment.trim() && (
                    <button
                      type='button'
                      onClick={() => setExpandedComment(expandedComment === i ? null : i)}
                      className={clsx(
                        'text-base-content/60 w-full px-10 pb-2 text-left text-xs whitespace-pre-wrap',
                        expandedComment !== i && 'line-clamp-3',
                      )}
                    >
                      {row.comment.trim()}
                    </button>
                  )}
                </li>
              ))}
              {rows.length > visibleCount && (
                <li className='flex justify-center py-2'>
                  <button
                    type='button'
                    className='btn btn-ghost btn-xs'
                    onClick={() => setVisibleCount((n) => n + PREVIEW_PAGE_SIZE)}
                  >
                    {_('Show more ({{shown}}/{{total}})', {
                      shown: Math.min(visibleCount, rows.length),
                      total: rows.length,
                    })}
                  </button>
                </li>
              )}
            </ul>

            {error && (
              <div role='alert' className='text-error flex flex-col gap-1 text-sm'>
                <span>{error}</span>
                {commitErrors && commitErrors.length > 0 && (
                  <ul className='max-h-24 list-disc space-y-0.5 overflow-y-auto ps-5 text-xs'>
                    {commitErrors.map((detail) => (
                      <li key={detail}>{detail}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className='border-base-200 bg-base-100 sticky bottom-0 z-10 -mx-6 mt-1 flex flex-wrap items-center justify-between gap-2 border-t px-6 py-4'>
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                disabled={total === 0}
                onClick={() => setSelected(rows.map(() => !allSelected))}
              >
                {allSelected
                  ? _('Clear selection ({{selected}}/{{total}})', {
                      selected: selectedCount,
                      total,
                    })
                  : _('Select all ({{selected}}/{{total}})', { selected: selectedCount, total })}
              </button>
              <div className='flex gap-2'>
                <button type='button' className='btn btn-ghost btn-sm' onClick={reset}>
                  {_('Back')}
                </button>
                <button
                  type='button'
                  className='btn btn-primary btn-sm'
                  disabled={loading || selectedCount === 0}
                  onClick={() => void handleImport()}
                >
                  {loading ? <span className='loading loading-spinner loading-xs' /> : _('OK')}
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {groupPrompt && (
        <Dialog
          isOpen
          onClose={() => {
            setGroupPrompt(null);
            setGroupPromptError(null);
          }}
          title={_('Enter the custom source group name')}
          boxClassName='sm:w-[380px]! sm:max-w-[380px]! sm:h-auto!'
        >
          <form
            className='flex flex-col gap-3 pt-2 pb-5'
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = groupPrompt.name.trim();
              if (trimmed && GROUP_DELIMITER_RE.test(trimmed)) {
                setGroupPromptError(_('Group name cannot contain commas or semicolons'));
                return;
              }
              setGroupPromptError(null);
              setCustomGroup(trimmed);
              setAppendGroup(groupPrompt.append);
              setGroupPrompt(null);
            }}
          >
            <input
              type='text'
              value={groupPrompt.name}
              onChange={(e) => {
                setGroupPromptError(null);
                setGroupPrompt({ ...groupPrompt, name: e.target.value });
              }}
              placeholder={_('Group name')}
              className='input input-sm input-bordered w-full'
            />
            {groupPromptError && (
              <p role='alert' className='text-error text-xs'>
                {groupPromptError}
              </p>
            )}
            <label className='flex cursor-pointer items-center justify-between text-sm'>
              <span>{_('Append to the original group')}</span>
              <input
                type='checkbox'
                className='toggle toggle-sm toggle-primary'
                checked={groupPrompt.append}
                onChange={(e) => setGroupPrompt({ ...groupPrompt, append: e.target.checked })}
              />
            </label>
            <div className='flex justify-end gap-2'>
              <button
                type='button'
                className='btn btn-ghost btn-sm'
                onClick={() => {
                  setGroupPrompt(null);
                  setGroupPromptError(null);
                }}
              >
                {_('Cancel')}
              </button>
              <button type='submit' className='btn btn-primary btn-sm'>
                {_('OK')}
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </Dialog>
  );
};

export default ImportPreviewDialog;
