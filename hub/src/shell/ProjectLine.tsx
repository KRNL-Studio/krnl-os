import { useState } from 'react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import { api, type Doc } from '../../shared/api';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { errorText } from '@/lib/errors';
import { modifierShortcut } from '@/lib/keys';

/**
 * What the project is for. Someone who may change it clicks it to edit in place, and it saves on blur or ⌘Enter. Empty, it shows nothing until
 * "Add description" in the "⋯" opens the field.
 */
export function Description({
  project,
  canManage,
  editing,
  onEditing,
}: {
  project: Doc<'projects'>;
  canManage: boolean;
  editing: boolean;
  onEditing: (v: boolean) => void;
}) {
  const update = useMutation(api.projects.update);
  const text = project.description ?? '';
  // The draft belongs to one project. Going from one project to another keeps this component mounted, so a draft kept for another
  // project is dropped rather than offered (and saved) here.
  const [kept, setKept] = useState({ projectId: project._id, text });
  const draft = kept.projectId === project._id ? kept.text : text;
  const setDraft = (value: string) => setKept({ projectId: project._id, text: value });
  if (editing)
    return (
      <Textarea
        autoFocus
        aria-label="Description"
        value={draft}
        maxLength={2000}
        rows={3}
        placeholder="What this project is for"
        className="cover-edit"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            setDraft(text);
            onEditing(false);
          } else if (modifierShortcut(e.nativeEvent, 'enter')) e.currentTarget.blur();
        }}
        onBlur={() => {
          onEditing(false);
          const next = draft.trim();
          if (next === text.trim()) return;
          void update({ projectId: project._id, description: next }).catch((e) => {
            setDraft(text);
            toast.error(errorText(e));
          });
        }}
      />
    );
  if (!text) return null;
  if (!canManage) return <p className="cover-line" data-fold="line">{text}</p>;
  return (
    <Hint label="Edit description">
      <Button
        variant="ghost"
        aria-label={`Edit description: ${text}`}
        onClick={() => {
          setDraft(text);
          onEditing(true);
        }}
        className="cover-line"
        data-fold="line"
      >
        <span>{text}</span>
      </Button>
    </Hint>
  );
}
