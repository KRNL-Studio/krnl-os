import { useCallback, useMemo } from 'react';
import { useQuery } from 'convex/react';
import { useSearchParams } from 'react-router';
import { CircleCheck, Folder, Shapes, Tag } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { ActiveFilter, FilterField } from '@/lib/filters';
import { filtersFromParams, filtersToParams } from './model';

/** The filters in the address (model.ts), shared by the list and the map. */
export function useHistoryFilters(): [ActiveFilter[], (f: ActiveFilter[]) => void] {
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => filtersFromParams(params), [params]);
  const set = useCallback((f: ActiveFilter[]) => setParams((p) => filtersToParams(p, f), { replace: true }), [setParams]);
  return [filters, set];
}

/** Project, Kind, Outcome and Topic, from what your history holds. Topics follow the chosen project. */
export function useHistoryFields(project?: string): FilterField[] {
  const projects = useQuery(api.history.projects);
  const facets = useQuery(api.history.facets, { project });
  return useMemo(() => {
    const values = (xs: string[] = []) => () => xs.map((x) => ({ id: x, label: x }));
    return [
      { id: 'project', label: 'Project', icon: Folder, single: true, values: values(projects?.map((p) => p.name)) },
      { id: 'kind', label: 'Kind', icon: Shapes, single: true, values: values(facets?.kinds) },
      { id: 'outcome', label: 'Outcome', icon: CircleCheck, single: true, values: values(facets?.outcomes) },
      { id: 'topic', label: 'Topic', icon: Tag, single: true, values: values(facets?.topics) },
    ];
  }, [projects, facets]);
}

