import { useCallback, useMemo, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { useModules } from '../contexts/ModulesContext';
import { usePermissions } from '../contexts/PermissionsContext';
import { NAV_GROUPS, isNavItemVisible } from '../lib/navigation';

/** Menu groups with only the entries this user may see; empty groups are left out. */
export const useVisibleNavGroups = () => {
  const { user } = useAuth();
  const { isEnabled } = useModules();
  const { can } = usePermissions();
  return user
    ? NAV_GROUPS
      .map(group => ({ ...group, items: group.items.filter(item => isNavItemVisible(item, { user, isEnabled, can })) }))
      .filter(group => group.items.length > 0)
    : [];
};

// Favourites and collapsed groups are a convenience of this browser. Storage can
// be blocked or hold anything, so reading and writing must never break the menu.
const readList = (key: string): string[] => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
};

/** A set of strings kept in localStorage. */
export const useStoredSet = (key: string) => {
  const [list, setList] = useState(() => readList(key));
  const toggle = useCallback((entry: string) => setList(prev => {
    const next = prev.includes(entry) ? prev.filter(x => x !== entry) : [...prev, entry];
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* keep it for this visit */ }
    return next;
  }), [key]);
  return useMemo(() => ({ list, has: (entry: string) => list.includes(entry), toggle }), [list, toggle]);
};

export const FAVORITES_KEY = 'nav-favorites';
export const COLLAPSED_GROUPS_KEY = 'nav-collapsed-groups';
export const readFavorites = () => readList(FAVORITES_KEY);
