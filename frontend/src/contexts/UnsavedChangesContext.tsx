import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useBlocker } from 'react-router';
import { useTranslation } from 'react-i18next';
import { useConfirm } from './ConfirmContext';

interface UnsavedChangesValue {
  setDirty: (id: string, dirty: boolean) => void;
  confirmDiscard: () => Promise<boolean>;
}

const UnsavedChangesContext = createContext<UnsavedChangesValue>({
  setDirty: () => {},
  confirmDiscard: async () => true,
});

/**
 * One guard for the whole app: the router supports a single blocker, so forms
 * report "dirty" here instead of each blocking on their own.
 */
export const UnsavedChangesProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useTranslation('common');
  const confirm = useConfirm();
  const dirtyForms = useRef(new Set<string>());

  const setDirty = useCallback((id: string, dirty: boolean) => {
    if (dirty) dirtyForms.current.add(id);
    else dirtyForms.current.delete(id);
  }, []);

  const confirmDiscard = useCallback(() => confirm({
    action: 'discardChanges',
    message: t('confirmDialog.unsavedMessage'),
    cancelLabel: t('confirmDialog.keepEditing'),
  }), [confirm, t]);

  // Reload, closing the tab, leaving for another site. Browsers show their own text.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyForms.current.size) e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  const blocker = useBlocker(useCallback(
    ({ currentLocation, nextLocation }: { currentLocation: { pathname: string }; nextLocation: { pathname: string } }) =>
      dirtyForms.current.size > 0 && currentLocation.pathname !== nextLocation.pathname,
    [],
  ));

  const asking = useRef(false);
  useEffect(() => {
    if (blocker.state !== 'blocked' || asking.current) return;
    asking.current = true;
    confirmDiscard().then(ok => {
      asking.current = false;
      if (ok) blocker.proceed();
      else blocker.reset();
    });
  }, [blocker, confirmDiscard]);

  const value = useMemo(() => ({ setDirty, confirmDiscard }), [setDirty, confirmDiscard]);
  return <UnsavedChangesContext.Provider value={value}>{children}</UnsavedChangesContext.Provider>;
};

/**
 * Watches a form for unsaved changes.
 *
 * `active` is "the form is open"; the value it has at that moment is the
 * baseline. Closing the form (also after a successful save) ends the watch, so
 * a saved form never asks. Pass files by name: a File serialises to `{}`.
 */
export function useUnsavedChanges<T>(active: boolean, value: T) {
  const { setDirty, confirmDiscard } = useContext(UnsavedChangesContext);
  const id = useId();
  const [baseline, setBaseline] = useState<{ value: T } | null>(null);

  // Adjusting state while rendering: the baseline belongs to the very render in
  // which the form opens, an effect would already see the first edit of autofill.
  if (active && !baseline) setBaseline({ value });
  if (!active && baseline) setBaseline(null);

  const dirty = active && !!baseline && JSON.stringify(value) !== JSON.stringify(baseline.value);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => {
    setDirty(id, dirty);
    return () => setDirty(id, false);
  }, [id, dirty, setDirty]);

  /** Runs `close` at once, or after confirmation when there are unsaved changes. */
  const guardClose = useCallback(async (close: () => void) => {
    if (dirtyRef.current && !(await confirmDiscard())) return;
    close();
  }, [confirmDiscard]);

  /** For values the app itself fills in after opening (not a user edit). */
  const patchBaseline = useCallback((patch: (value: T) => T) => {
    setBaseline(b => (b ? { value: patch(b.value) } : b));
  }, []);

  return { dirty, guardClose, patchBaseline };
}
