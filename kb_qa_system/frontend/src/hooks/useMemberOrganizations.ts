import { useCallback, useEffect, useRef, useState } from 'react';
import { listAdminOrganizations, listMyOrganizations, type OrganizationSummary } from '@/api/organizations';

/** Document scopes follow actual memberships, including for site administrators. */
export function useMemberOrganizations(userId: number | undefined, includeAdminTargets = false) {
  const [state, setState] = useState<{ userId: number; items: OrganizationSummary[]; failed: boolean }>();
  const [targets, setTargets] = useState<{ userId: number; items: OrganizationSummary[]; failed: boolean }>();
  const sequence = useRef<symbol>();
  const refresh = useCallback(() => {
    const request = Symbol();
    sequence.current = request;
    if (!includeAdminTargets || !userId) setTargets(undefined);
    if (!userId) { setState(undefined); return; }
    if (includeAdminTargets) {
      void listAdminOrganizations().then(rows => {
        if (sequence.current === request) setTargets({ userId, items: rows.filter(item => item.isActive), failed: false });
      }).catch(() => {
        if (sequence.current === request) setTargets({ userId, items: [], failed: true });
      });
    }
    void listMyOrganizations().then(rows => {
      if (sequence.current !== request) return;
      const items = rows.filter(row => row.status === 'active' && row.organization.isActive)
        .map(row => ({ ...row.organization, role: row.role }));
      setState({ userId, items, failed: false });
    }).catch(() => {
      if (sequence.current === request) setState({ userId, items: [], failed: true });
    });
  }, [userId, includeAdminTargets]);
  useEffect(() => {
    refresh();
    const focus = () => { if (!document.hidden) refresh(); };
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', focus);
    return () => {
      sequence.current = undefined;
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', focus);
    };
  }, [refresh]);
  const current = state?.userId === userId ? state : undefined;
  const admin = includeAdminTargets && targets?.userId === userId ? targets : undefined;
  return { items: current?.items ?? [], failed: !!current?.failed, ready: !userId || !!current, refresh,
    adminTargets: admin?.items ?? [], targetsFailed: !!admin?.failed };
}
