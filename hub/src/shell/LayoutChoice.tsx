import { SegmentedControl } from '@/components/ui/segmented';
import { layouts, saveLayout } from './layout';
import { setLook } from '@/theme/resolver';
import { useLayoutChoice } from './useLayoutChoice';

function Preview({ name }: { name: string }) {
  return (
    <svg aria-hidden viewBox="0 0 42 28" fill="none" stroke="currentColor">
      <rect x="1" y="1" width="40" height="26" rx="4" />
      {name === 'rail' && <path d="M9 1v26M4 7h2M4 11h2M4 15h2" />}
      {name === 'path' && <path d="M1 9h40M5 5h5M13 5h6M22 5h6" />}
      {name === 'tree' && <path d="M17 1v26M4 7h8M7 11h6M7 15h6M4 19h8" />}
    </svg>
  );
}

export function LayoutChoice() {
  const layout = useLayoutChoice();
  return (
    <SegmentedControl
      aria-label="Layout"
      className="layout-choice"
      block
      value={layout.id}
      onValueChange={(id) => {
        saveLayout(id);
        setLook({ words: id === 'tree' });
      }}
      items={layouts.map((item) => ({ value: item.id, label: item.name, preview: <Preview name={item.navigation} /> }))}
    />
  );
}
