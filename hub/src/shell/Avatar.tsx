import { Bot } from 'lucide-react';
import { cn } from '@/lib/utils';

const TONES = ['#4f46e5', '#0e7490', '#15803d', '#b45309', '#be123c', '#7e22ce'];
function tone(name: string) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return TONES[Math.abs(h) % TONES.length];
}

/** A person's picture or initials; an agent gets a robot on its colour. */
export function Avatar({
  name,
  url,
  agent = false,
  size = 24,
  className,
}: {
  name: string;
  url?: string;
  agent?: boolean;
  size?: number;
  className?: string;
}) {
  const style = { width: size, height: size, fontSize: Math.max(10, size * 0.42) };
  if (url && !agent) {
    return <img src={url} alt="" className={cn('shrink-0 rounded-full object-cover', className)} style={style} />;
  }
  const initials = name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
  return (
    <span
      aria-hidden
      className={cn('inline-flex shrink-0 items-center justify-center font-semibold text-white', agent ? 'rounded-md' : 'rounded-full', className)}
      style={{ ...style, background: tone(name) }}
    >
      {agent ? <Bot style={{ width: size * 0.6, height: size * 0.6 }} /> : initials}
    </span>
  );
}
