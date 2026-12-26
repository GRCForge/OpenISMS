import React, { useId } from 'react';
import { Link, useLocation } from 'react-router';
import { BookOpen, ChevronDown, Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../contexts/AuthContext';
import { COLLAPSED_GROUPS_KEY, FAVORITES_KEY, useStoredSet, useVisibleNavGroups } from '../hooks/useNavigation';
import { isNavItemActive, navLabelKey } from '../lib/navigation';
import type { NavItem } from '../lib/navigation';

interface SidebarNavProps {
  /** Icon-only sidebar: no headings, so nothing can be folded away. */
  collapsed: boolean;
  overdueCount: number;
  onNavigate: () => void;
}

const headingClass = 'text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400';

export const SidebarNav: React.FC<SidebarNavProps> = ({ collapsed, overdueCount, onNavigate }) => {
  const { t } = useTranslation('nav');
  const { user } = useAuth();
  const { pathname } = useLocation();
  const groups = useVisibleNavGroups();
  const favorites = useStoredSet(FAVORITES_KEY);
  const collapsedGroups = useStoredSet(COLLAPSED_GROUPS_KEY);
  const idPrefix = useId();

  const items = groups.flatMap(group => group.items);
  // Taken from the visible entries: a favourite whose permission or module is
  // gone disappears here just as it does below, and returns with it.
  const favoriteItems = favorites.list.flatMap(path => items.find(item => item.path === path) ?? []);
  // A single entry (employees) needs no favourites.
  const canFavorite = items.length > 1;

  const renderItem = (item: NavItem) => {
    const active = isNavItemActive(item.path, pathname);
    const showBadge = item.path === '/reminders' && overdueCount > 0;
    const labelKey = navLabelKey(item, user);
    const label = t(`items.${labelKey}.label`);
    const Icon = labelKey === 'myEmployee' ? BookOpen : item.icon;
    const isFavorite = favorites.has(item.path);
    const starLabel = t(isFavorite ? 'favorites.remove' : 'favorites.add', { name: label });
    return (
      <li key={item.path} className="group relative">
        <Link
          to={item.path}
          onClick={onNavigate}
          aria-current={active ? 'page' : undefined}
          aria-label={collapsed ? label : undefined}
          title={collapsed ? label : t(`items.${labelKey}.hint`)}
          className={`relative flex items-center ${collapsed ? 'justify-center px-2 py-2' : `gap-2.5 pl-3 ${canFavorite ? 'pr-9' : 'pr-3'} py-1.5 lg:py-1`} rounded-lg text-sm transition-all focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-500 dark:focus-visible:ring-blue-400 ${
            active
              ? 'bg-blue-600 text-white shadow-xs'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800'
          }`}
        >
          <Icon size={15} className="shrink-0" />
          {!collapsed && <span className="flex-1 min-w-0 truncate leading-tight font-medium">{label}</span>}
          {!collapsed && showBadge && (
            <span className="bg-red-600 text-white text-xs font-bold px-1.5 rounded-full min-w-[20px] text-center shrink-0">{overdueCount}</span>
          )}
          {collapsed && showBadge && <span className="absolute top-0.5 right-0.5 w-2 h-2 bg-red-500 rounded-full" />}
        </Link>
        {/* Beside the link, not in it: two controls, two tab stops. Hidden until
            hover or focus with a mouse, always there on touch screens. */}
        {!collapsed && canFavorite && (
          <button
            type="button"
            onClick={() => favorites.toggle(item.path)}
            aria-label={starLabel}
            title={starLabel}
            className={`absolute right-1 top-1/2 -translate-y-1/2 p-1.5 rounded-md transition-opacity focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 ${
              active
                ? 'text-white hover:bg-blue-700 focus-visible:ring-white'
                : 'text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700 focus-visible:ring-blue-500 dark:focus-visible:ring-blue-400'
            } ${isFavorite ? '' : 'opacity-0 group-hover:opacity-100 [@media(hover:none)]:opacity-100'}`}
          >
            <Star size={13} className={isFavorite ? `fill-current ${active ? '' : 'text-amber-500 dark:text-amber-400'}` : ''} />
          </button>
        )}
      </li>
    );
  };

  return (
    <nav aria-label={t('mainNavigation')} className="flex-1 overflow-y-auto px-3 py-2 space-y-2 custom-scrollbar">
      {canFavorite && favoriteItems.length > 0 && (
        <div className={collapsed ? 'pb-2 border-b border-gray-200/60 dark:border-slate-700/60' : ''}>
          {!collapsed && <p id={`${idPrefix}-fav`} className={`${headingClass} px-2 py-1`}>{t('favorites.title')}</p>}
          <ul className="space-y-0.5" aria-labelledby={collapsed ? undefined : `${idPrefix}-fav`} aria-label={collapsed ? t('favorites.title') : undefined}>
            {favoriteItems.map(renderItem)}
          </ul>
        </div>
      )}
      {groups.map(group => {
        const listId = `${idPrefix}-${group.groupKey}`;
        const current = group.items.some(item => isNavItemActive(item.path, pathname));
        const open = collapsed || current || !collapsedGroups.has(group.groupKey);
        const label = t(`groups.${group.groupKey}`);
        return (
          <div key={group.groupKey}>
            {!collapsed && (
              <button
                type="button"
                aria-expanded={open}
                aria-controls={open ? listId : undefined}
                aria-disabled={current || undefined}
                title={current ? t('groupStaysOpen') : undefined}
                onClick={() => { if (!current) collapsedGroups.toggle(group.groupKey); }}
                className={`${headingClass} w-full flex items-center justify-between gap-2 px-2 py-1 rounded-md text-left transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-500 dark:focus-visible:ring-blue-400 ${current ? 'cursor-default' : 'hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800'}`}
              >
                <span className="truncate">{label}</span>
                <span className="flex items-center gap-1.5 shrink-0">
                  {!open && <span aria-hidden="true" className="font-medium tracking-normal">{group.items.length}</span>}
                  <ChevronDown size={14} aria-hidden="true" className={`transition-transform ${open ? '' : '-rotate-90'} ${current ? 'opacity-30' : ''}`} />
                </span>
              </button>
            )}
            {open && (
              <ul id={listId} aria-label={label} className="space-y-0.5">
                {group.items.map(renderItem)}
              </ul>
            )}
          </div>
        );
      })}
    </nav>
  );
};
