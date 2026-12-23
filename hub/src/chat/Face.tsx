import { initialsOf } from '@/shell/initials';

/** Who is speaking, beside their first words: a person's picture or first letter in a circle, and the cursor every AI has on a tile. */
export function Face({ name, url, ai }: { name: string; url?: string; ai: boolean }) {
  if (ai)
    return (
      <span className="face" data-ai role="img" aria-label="AI">
        <svg viewBox="0 0 28 36" aria-hidden>
          <path d="M3 2v28l7.2-7 5.4 11 5.4-2.5-5-10.8H26z" />
        </svg>
      </span>
    );
  if (url) return <img className="face" src={url} alt="" />;
  return (
    <span className="face" aria-hidden>
      {initialsOf(name).slice(0, 1)}
    </span>
  );
}
