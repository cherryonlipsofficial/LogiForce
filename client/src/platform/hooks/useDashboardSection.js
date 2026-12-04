import { useQuery } from '@tanstack/react-query';
import { getDashboardSection } from '../api/platformApi';

/** React Query key of a dashboard section: each section loads, fails and retries on its own. */
export const dashboardQueryKey = (key) => ['platform', 'dashboard', key];

/** True when the server refused the section (the caller's role lacks its permission). */
export const isForbidden = (error) => error?.response?.status === 403;

/** One dashboard section, GET /api/platform/dashboard/:key. A 401 or 403 is not retried. */
export function useDashboardSection(key) {
  return useQuery({
    queryKey: dashboardQueryKey(key),
    queryFn: () => getDashboardSection(key),
    staleTime: 60 * 1000,
    retry: (count, error) => ![401, 403].includes(error?.response?.status) && count < 2,
  });
}
