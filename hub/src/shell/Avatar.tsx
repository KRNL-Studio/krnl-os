import { Bot } from 'lucide-react';
import { cn } from '@/lib/utils';

// The room colours, deep enough for white initials.
const TONES = ['#5b4bff', '#1f7ae0', '#0e9f73', '#e0692a', '#e8466f', '#7c5cf5'];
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
    .map((w) => w[0].toUpperCase())
    .join('');
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex shrink-0 items-center justify-center font-semibold tracking-tight text-white shadow-[inset_0_0_0_1px_rgb(255_255_255/0.14),inset_0_1px_0_rgb(255_255_255/0.2)]',
        agent ? 'rounded-[28%]' : 'rounded-full',
        className,
      )}
      style={{ ...style, fontSize: Math.max(9, size * 0.38), background: `linear-gradient(155deg, color-mix(in oklch, ${tone(name)}, white 22%), ${tone(name)} 70%)` }}
    >
      {agent ? <Bot style={{ width: size * 0.6, height: size * 0.6 }} /> : initials}
    </span>
  );
}
