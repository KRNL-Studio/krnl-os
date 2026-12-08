import { Copy, Plus, X } from 'lucide-react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { PopoverTrigger } from '@/components/ui/popover';

export function Toolbar({ copy, busy, rows, open }: Props) {
  return (
    <div>
      <Button size="icon-sm" variant="ghost" title="Copy" onClick={copy}>
        <Copy />
      </Button>
      <Button
        size="sm"
        disabled={busy}
        title={busy ? 'Saving first' : undefined}
        onClick={open}
      >
        Publish
      </Button>
      {rows.map((r) => (
        <Link key={r.id} title={r.title} to={r.href} className="truncate">
          {r.title}
        </Link>
      ))}
      <button type="button" aria-label="Close" title="Close" onClick={open}>
        <X />
      </button>
      <span title="Full name">{short}</span>
      <PopoverTrigger render={<Button size="icon-sm" variant="ghost" title="Add view" />}>
        <Plus />
      </PopoverTrigger>
      <Card title="Heading" onClick={open} />
      <Button title="" onClick={open}>Empty</Button>
      <input title="Search" value={q} onChange={setQ} />
      <Button
        title={`Line one
line two`}
        onClick={open}
      >
        <Plus />
      </Button>
    </div>
  );
}
