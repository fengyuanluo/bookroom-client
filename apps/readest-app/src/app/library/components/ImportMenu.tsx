import clsx from 'clsx';
import { MdContentPaste, MdLanguage } from 'react-icons/md';
import { LuLibrary } from 'react-icons/lu';
import { IoFileTray } from 'react-icons/io5';
import { PiBooks } from 'react-icons/pi';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { getCurrentRemote } from '@/services/remote';
import { useSearchSourceStore } from '@/store/searchSourceStore';
import { useSettingsStore } from '@/store/settingsStore';
import MenuItem from '@/components/MenuItem';
import Menu from '@/components/Menu';
import { hasActiveExternalSearchSource } from '../utils/remoteDisplay';

export interface ImportMenuProps {
  menuClassName?: string;
  setIsDropdownOpen?: (open: boolean) => void;
  onImportBooksFromFiles: () => void;
  onImportPastedText?: () => void;
  onImportBooksFromDirectory?: () => void;
  onImportFromWebBrowser?: () => void;
  onOpenCatalogManager: () => void;
  onOpenServerCatalog?: () => void;
}

const ImportMenu: React.FC<ImportMenuProps> = ({
  menuClassName,
  setIsDropdownOpen,
  onImportBooksFromFiles,
  onImportPastedText,
  onImportBooksFromDirectory,
  onImportFromWebBrowser,
  onOpenCatalogManager,
  onOpenServerCatalog,
}) => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const settings = useSettingsStore((state) => state.settings);
  const storeSources = useSearchSourceStore((state) => state.sources);
  const canBrowseLibrary =
    Boolean(onOpenServerCatalog) &&
    (getCurrentRemote(settings) === 'bookroom' ||
      hasActiveExternalSearchSource(storeSources, settings?.searchSources));

  const handleImportFromFiles = () => {
    onImportBooksFromFiles();
    setIsDropdownOpen?.(false);
  };

  const handleImportPastedText = () => {
    onImportPastedText?.();
    setIsDropdownOpen?.(false);
  };

  const handleImportFromDirectory = () => {
    onImportBooksFromDirectory?.();
    setIsDropdownOpen?.(false);
  };

  const handleImportFromWebBrowser = () => {
    onImportFromWebBrowser?.();
    setIsDropdownOpen?.(false);
  };

  const handleOpenCatalogManager = () => {
    onOpenCatalogManager();
    setIsDropdownOpen?.(false);
  };

  const handleOpenServerCatalog = () => {
    onOpenServerCatalog?.();
    setIsDropdownOpen?.(false);
  };

  return (
    <Menu
      className={clsx(
        'dropdown-content bg-base-100 rounded-box relative! z-[1] mt-3 p-2 shadow-sm',
        menuClassName,
      )}
      onCancel={() => setIsDropdownOpen?.(false)}
    >
      {canBrowseLibrary && (
        <>
          <MenuItem
            label={_('Browse Library')}
            Icon={<PiBooks className='h-5 w-5' />}
            onClick={handleOpenServerCatalog}
          />
          <hr aria-hidden='true' className='border-base-200 my-1' />
        </>
      )}
      <MenuItem
        label={_('From Local File')}
        Icon={<IoFileTray className='h-5 w-5' />}
        onClick={handleImportFromFiles}
      />
      {onImportBooksFromDirectory && (
        <MenuItem
          label={_('From Directory')}
          Icon={<IoFileTray className='h-5 w-5' />}
          onClick={handleImportFromDirectory}
        />
      )}
      {onImportPastedText && (
        <MenuItem
          label={_('From Pasted Text')}
          Icon={<MdContentPaste className='h-5 w-5' />}
          onClick={handleImportPastedText}
        />
      )}
      <hr aria-hidden='true' className='border-base-200 my-1' />
      {onImportFromWebBrowser && (
        <MenuItem
          label={_('From Web Browser')}
          Icon={<MdLanguage className='h-5 w-5' />}
          onClick={handleImportFromWebBrowser}
        />
      )}
      <MenuItem
        label={appService?.isOnlineCatalogsAccessible ? _('Online Library') : _('OPDS Catalogs')}
        Icon={<LuLibrary className='h-5 w-5' />}
        onClick={handleOpenCatalogManager}
      />
    </Menu>
  );
};

export default ImportMenu;
