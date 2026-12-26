import type React from 'react';
import {
  AlertOctagon, AlertTriangle, BarChart3, Bell, BookOpen, Bot, Bug, Building2, Car, CheckCircle,
  CheckSquare, ClipboardCheck, FileText, LayoutDashboard, LayoutList, LifeBuoy, Network, Radar, Radio, Scale,
  Server, Settings, Share2, Shield, ShieldAlert, ShieldCheck, Target, Upload, UserCheck, Users, Zap,
} from 'lucide-react';
import type { ModuleKey } from '../contexts/ModulesContext';
import type { User } from '../types';
import { hasRole, onlyRoles } from './permissions';

export interface NavItem {
  path: string;
  icon: React.FC<any>;
  labelKey: string;
  adminOnly?: boolean;
  roles?: string[];
  badge?: number;
  module?: ModuleKey;
  /**
   * Permission that governs this entry, as [module, action] in the backend's
   * matrix. Where the matrix defines it, it decides; where it says nothing, the
   * roles/adminOnly rule below still applies. Without this the sidebar decided
   * from role lists alone while the API decided from the matrix, so the two drift
   * apart the moment an admin edits it.
   */
  perm?: [string, string];
}

export interface NavGroup {
  groupKey: string;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    groupKey: 'cockpit',
    items: [
      { path: '/',       icon: LayoutDashboard, labelKey: 'dashboard' },
      { path: '/my',     icon: LayoutList,      labelKey: 'my' },
      { path: '/report', icon: BarChart3,        labelKey: 'report', perm: ['reports','view'] },
    ],
  },
  {
    groupKey: 'governance',
    items: [
      { path: '/compliance',         icon: CheckCircle,  labelKey: 'compliance', perm: ['compliance','view'] },
      { path: '/controls',           icon: ShieldCheck,  labelKey: 'controls', perm: ['controls','view'] },
      { path: '/policies',           icon: FileText,     labelKey: 'policies', perm: ['policies','view'] },
      { path: '/vvt',                icon: BookOpen,     labelKey: 'vvt',               module: 'dsgvo', perm: ['vvt','view'] },
      { path: '/subject-requests',   icon: UserCheck,    labelKey: 'subjectRequests',   roles: ['admin', 'dpo', 'assessor'], module: 'dsgvo', perm: ['subject_requests','view'] },
      { path: '/legal-requirements', icon: Scale,        labelKey: 'legalRequirements', roles: ['admin', 'assessor', 'dpo'], perm: ['legal_requirements','view'] },
    ],
  },
  {
    groupKey: 'frameworks',
    items: [
      { path: '/iso27001',           icon: ShieldCheck,  labelKey: 'iso27001',          module: 'iso27001', roles: ['admin', 'assessor', 'it-staff'], perm: ['iso27001','view'] },
      { path: '/bsi-grundschutz',    icon: BookOpen,     labelKey: 'bsiGrundschutz',    module: 'bsi_grundschutz', roles: ['admin', 'assessor'], perm: ['bsi_grundschutz','view'] },
      { path: '/nis2',               icon: AlertOctagon, labelKey: 'nis2',              module: 'nis2', roles: ['admin', 'assessor', 'dpo'], perm: ['nis2','view'] },
      { path: '/c5',                 icon: Shield,       labelKey: 'c5',                module: 'c5', roles: ['admin', 'assessor', 'it-staff'], perm: ['c5','view'] },
      { path: '/tisax',              icon: Car,          labelKey: 'tisax',             module: 'tisax', roles: ['admin', 'assessor'], perm: ['tisax','view'] },
      { path: '/ai-act',             icon: Bot,          labelKey: 'aiAct',             module: 'ai_act', roles: ['admin', 'assessor', 'dpo'], perm: ['ai_act','view'] },
      { path: '/dora',               icon: Zap,          labelKey: 'dora',              module: 'dora', roles: ['admin', 'assessor', 'it-staff'], perm: ['dora','view'] },
    ],
  },
  {
    groupKey: 'operations',
    items: [
      { path: '/assets',    icon: Server,       labelKey: 'assets', perm: ['assets','view'] },
      { path: '/cves',      icon: AlertTriangle, labelKey: 'cves', module: 'discovery', roles: ['admin', 'assessor', 'it-staff'], perm: ['assets','cve'] },
      { path: '/discovery', icon: Radar,        labelKey: 'discovery',  adminOnly: true, module: 'discovery', perm: ['discovery','access'] },
      { path: '/threat-intel', icon: Radio,     labelKey: 'threatIntel', module: 'threat_intel', perm: ['threat_intel','view'] },
      { path: '/risks',     icon: ShieldAlert,  labelKey: 'risks', perm: ['risks','view'] },
      { path: '/vulnerabilities', icon: Bug,   labelKey: 'vulnerabilities', roles: ['admin', 'assessor', 'it-staff', 'dpo', 'owner', 'management'], perm: ['vulnerabilities','view'] },
      { path: '/incidents', icon: AlertOctagon, labelKey: 'incidents', perm: ['incidents','view'] },
      { path: '/tasks',     icon: CheckSquare,  labelKey: 'tasks', perm: ['tasks','view'] },
      { path: '/pentests',  icon: Target,       labelKey: 'pentests',   module: 'pentest', roles: ['admin', 'assessor', 'it-staff'], perm: ['pentests','view'] },
    ],
  },
  {
    groupKey: 'resources',
    items: [
      { path: '/vendors',     icon: Building2,      labelKey: 'vendors', perm: ['vendors','view'] },
      { path: '/contacts',    icon: Users,          labelKey: 'contacts' },
      { path: '/topology',    icon: Network,        labelKey: 'topology', perm: ['assets','view'] },
      { path: '/graph',       icon: Share2,         labelKey: 'graph', perm: ['graph','view'] },
      { path: '/assessments', icon: ClipboardCheck, labelKey: 'assessments', perm: ['assessments','view'] },
      { path: '/reminders',   icon: Bell,           labelKey: 'reminders', perm: ['reminders','view'] },
      { path: '/bcm',         icon: LifeBuoy,       labelKey: 'bcm',  module: 'bcm', roles: ['admin', 'assessor'], perm: ['bcm','view'] },
    ],
  },
  {
    groupKey: 'system',
    items: [
      { path: '/import', icon: Upload,   labelKey: 'import', adminOnly: true, perm: ['import','access'] },
      { path: '/admin',  icon: Settings, labelKey: 'admin',  adminOnly: true },
    ],
  },
];

interface NavAccess {
  user: User | null;
  isEnabled: (module: ModuleKey) => boolean;
  can: (module: string, action: string, fallback?: boolean) => boolean;
}

/** The one rule for which entries a user sees — sidebar, favourites and command palette use it. */
export const isNavItemVisible = (item: NavItem, { user, isEnabled, can }: NavAccess): boolean => {
  if (onlyRoles(user, 'employee')) {
    return item.path === '/my';
  }
  // Module toggle first: an entry for a module this installation
  // does not run is not a permission question.
  if (item.module && !isEnabled(item.module)) return false;
  const roleAllows = (!item.adminOnly || hasRole(user, 'admin'))
    && (!item.roles || hasRole(user, item.roles));
  if (item.perm) return can(item.perm[0], item.perm[1], roleAllows);
  return roleAllows;
};

export const isNavItemActive = (path: string, pathname: string) =>
  path === '/' ? pathname === '/' : pathname.startsWith(path);

/** Key below nav:items; employees see "My Training" instead of "My Area". */
export const navLabelKey = (item: NavItem, user: User | null) =>
  item.path === '/my' && onlyRoles(user, 'employee') ? 'myEmployee' : item.labelKey;
