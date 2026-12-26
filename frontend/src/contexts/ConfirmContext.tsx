import React, { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, HelpCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Modal } from '../components/ui/Modal';
import { Button } from '../components/ui/Button';

// Each action has a title and a button text in common:confirmDialog.actions.
const NEUTRAL_ACTIONS = ['activate', 'saveMethodology', 'carryOver'] as const;
type DestructiveAction =
  | 'delete' | 'remove' | 'deactivateUser' | 'decommission' | 'revokeApproval'
  | 'resetPermissions' | 'discardPreview' | 'discardChanges';
export type ConfirmAction = DestructiveAction | (typeof NEUTRAL_ACTIONS)[number];

// What the action does, texts in common:confirmDialog.effects. Only list an
// effect the backend route really has.
export type ConfirmEffect =
  | 'permanent' | 'fileRemoved' | 'filesRemoved' | 'tasksCancelled' | 'riskChildren'
  | 'userDeactivated' | 'assetsDecommissioned' | 'groupRoles' | 'roleRevoked'
  | 'tokenInvalid' | 'passkeyInvalid' | 'findingsRemoved' | 'refusedIfUsed'
  | 'approvalCleared' | 'permissionsDefault';

export interface ConfirmOptions {
  action: ConfirmAction;
  message: string;
  /** Name or reference of the record, when the message does not contain it. */
  subject?: string | null;
  effects?: ConfirmEffect[];
  cancelLabel?: string;
}

type Confirm = (options: ConfirmOptions) => Promise<boolean>;

// Without a provider nothing may be confirmed, so the default answer is "no".
const ConfirmContext = createContext<Confirm>(async () => false);

/** `if (!(await confirm({ … }))) return;` — always await it: a promise is truthy. */
export const useConfirm = () => useContext(ConfirmContext);

export const ConfirmProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useTranslation('common');
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const descriptionId = useId();

  const settle = useCallback((ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setOptions(null);
  }, []);

  const confirm = useCallback<Confirm>((next) => new Promise<boolean>((resolve) => {
    // A second question replaces an open one, which then counts as cancelled.
    resolver.current?.(false);
    resolver.current = resolve;
    setOptions(next);
  }), []);

  useEffect(() => () => { resolver.current?.(false); }, []);

  const danger = !!options && !(NEUTRAL_ACTIONS as readonly string[]).includes(options.action);
  const Icon = danger ? AlertTriangle : HelpCircle;

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {options && (
        <Modal
          open
          role="alertdialog"
          onClose={() => settle(false)}
          title={t(`confirmDialog.actions.${options.action}.title`)}
          describedBy={descriptionId}
          initialFocusRef={cancelRef}
        >
          <div id={descriptionId} className="flex gap-4">
            <div className={`shrink-0 w-10 h-10 rounded-full flex items-center justify-center ${danger ? 'bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400' : 'bg-blue-100 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400'}`}>
              <Icon size={20} aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1 space-y-3">
              <p className="text-sm text-gray-900 dark:text-slate-100 break-words">{options.message}</p>
              {options.subject && (
                <p className="px-3 py-2 rounded-lg bg-gray-100 dark:bg-slate-800 text-sm font-semibold text-gray-900 dark:text-white break-words">{options.subject}</p>
              )}
              {!!options.effects?.length && (
                <ul className="list-disc pl-5 space-y-1 text-sm text-gray-600 dark:text-slate-300">
                  {options.effects.map(effect => <li key={effect}>{t(`confirmDialog.effects.${effect}`)}</li>)}
                </ul>
              )}
            </div>
          </div>
          <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-3 mt-6">
            <Button ref={cancelRef} type="button" variant="secondary" onClick={() => settle(false)} className="justify-center">
              {options.cancelLabel ?? t('actions.cancel')}
            </Button>
            <Button type="button" variant={danger ? 'destructive' : 'primary'} onClick={() => settle(true)} className="justify-center">
              {t(`confirmDialog.actions.${options.action}.button`)}
            </Button>
          </div>
        </Modal>
      )}
    </ConfirmContext.Provider>
  );
};
