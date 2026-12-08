import { Copy, Plus, X } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { PopoverTrigger } from '@/components/ui/popover';
import { Hint } from '@/components/Hint';

export function Toolbar({ copy, busy, rows, open }: Props) {
  return (
    <div>
      <Hint label="Copy">
        <Button size="icon-sm" variant="ghost" aria-label="Copy" onClick={copy}>
          <Copy />
        </Button>
      </Hint>
      <Hint label={busy ? 'Saving first' : undefined}>
        <Button
          size="sm"
          disabled={busy}
          onClick={open}
        >
          Publish
        </Button>
      </Hint>
      {rows.map((r) => (
        <Hint key={r.id} label={r.title}>
          <Link to={r.href} className="truncate">
            {r.title}
          </Link>
        </Hint>
      ))}
      <Hint label="Close">
        <button type="button" aria-label="Close" onClick={open}>
          <X />
        </button>
      </Hint>
      <span title="Full name">{short}</span>
      <Hint label="Add view">
        <PopoverTrigger render={<Button size="icon-sm" variant="ghost" aria-label="Add view" />}>
          <Plus />
        </PopoverTrigger>
      </Hint>
      <Card title="Heading" onClick={open} />
      <Button title="" onClick={open}>Empty</Button>
      <Hint label="Search"><input aria-label="Search" value={q} onChange={setQ} /></Hint>
      <Hint label={`Line one
line two`}>
        <Button
          aria-label={`Line one
line two`}
          onClick={open}
        >
          <Plus />
        </Button>
      </Hint>
    </div>
  );
}
