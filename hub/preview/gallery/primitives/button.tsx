import { Plus, Trash2 } from 'lucide-react';
import { WorkingIcon } from '@/components/WorkingIcon';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { Hint } from '@/components/Hint';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

export const button: GalleryEntry = {
  id: 'button',
  name: 'Button',
  source: 'components/ui/button.tsx',
  owner: 'wave 1',
  render: () => (
    <>
      <Specimen label="primary">
        <Button>Create project</Button>
        <Button disabled><WorkingIcon /> Creating project</Button>
      </Specimen>
      <Specimen label="attention">
        <Button variant="attention" size="sm">Answer</Button>
      </Specimen>
      <Specimen label="secondary">
        <Button variant="secondary">Leave workspace</Button>
      </Specimen>
      <Specimen label="ghost">
        <Button variant="ghost" size="sm">
          <Plus aria-hidden /> New issue <Kbd>C</Kbd>
        </Button>
        <Hint label="New issue" shortcut="issue.new">
          <Button variant="ghost" size="icon-sm" aria-label="New issue">
            <Plus aria-hidden />
          </Button>
        </Hint>
      </Specimen>
      <Specimen label="danger">
        <Button variant="danger">
          <Trash2 aria-hidden /> Delete
        </Button>
      </Specimen>
      <Specimen label="link">
        <Button variant="link">Read the guide</Button>
      </Specimen>
      <Specimen label="sizes">
        <Button variant="secondary" size="xs">xs 24</Button>
        <Button variant="secondary" size="sm">sm 28</Button>
        <Button variant="secondary">default 32</Button>
        <Button variant="secondary" size="lg">lg 36</Button>
      </Specimen>
    </>
  ),
};
