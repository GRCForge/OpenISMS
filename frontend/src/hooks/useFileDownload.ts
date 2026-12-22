import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useToast } from '../contexts/ToastContext';
import { downloadFile } from '../lib/export';

// Save a file from an API path (relative to /api). The session lives in the
// Authorization header, so a plain <a href="/api/…"> cannot load these files.
export const useFileDownload = () => {
  const { t } = useTranslation('common');
  const toast = useToast();
  return useCallback(async (path: string) => {
    try {
      await downloadFile(path);
    } catch {
      toast.error(t('common:actions.downloadFailed'));
    }
  }, [t, toast]);
};
