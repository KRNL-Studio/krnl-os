import { createRoot } from 'react-dom/client';
import { Landing } from '@/pages/Landing';

export function startLanding() {
  createRoot(document.getElementById('root')!).render(<Landing />);
}
