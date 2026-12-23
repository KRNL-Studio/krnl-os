import { useSearchParams } from 'react-router';
import { Runs } from '@/lib/lazyPages';
import { YourAIs } from './YourAIs';

export function AgentsPage() {
  const [params] = useSearchParams();
  return params.has('runs') || params.has('run') || params.has('agent') ? <Runs /> : <YourAIs key={params.toString()} />;
}
