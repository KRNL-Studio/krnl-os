import { Button } from '@/components/ui/button';
import { aiName } from '@/lib/aiName';
import { useMinute } from '@/lib/useMinute';
import { listOf } from './send';
import { answerWords, reaches } from './threadAnswers';
import type { ThreadAnswers } from './useThreadAnswers';

/** Who will answer a reply, above the words of it, and the way to make it a note for people only. */
export function AnswerLine({ answers: { who, off, set }, named, disabled }: {
  answers: ThreadAnswers;
  /** Whom the words name. A reply that names someone goes to them. */
  named: { id: string; name: string }[];
  disabled?: boolean;
}) {
  const now = useMinute();
  const name = who && aiName(who.name);
  const others = named.length > 0 && !named.some((x) => x.id === who?.agentId);
  const words = who && (others ? `This goes to ${listOf(named.map((x) => aiName(x.name)))}. ${name} will not answer.` : named.length ? `${name} is tagged` : answerWords(who, off, now));
  return (
    <div className="composer-answers" data-answers={who ? (others || off || !reaches(who) ? 'no' : 'yes') : 'loading'}>
      <p role="status">{words}</p>
      {who && !named.length && reaches(who) && (
        <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => set(!off)}>
          {off ? `Let ${name} answer` : 'People only'}
        </Button>
      )}
    </div>
  );
}
