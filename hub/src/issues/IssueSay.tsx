import { useContext } from 'react';
import type { Id } from '../../shared/api';
import { DateField } from '@/components/DateField';
import { aiName } from '@/lib/aiName';
import { WorkspaceContext } from '@/shell/workspace';
import { dueWords, isClosed, priorityOf, priorityWords, STATUS, type Status } from './meta';
import { AssigneePicker, PriorityPicker, StatusPicker } from './pickers';
import './say.css';

const word = (children: string) => ({ className: 'issue-word', children });

/** The four things people ask about an issue, as one sentence. Each underlined part is the control that changes it. */
export function IssueSay({
  status,
  priority,
  assignee,
  due: dueDate,
  projectId,
  folderId,
  disabled,
  askBeforeRun,
  onStatus,
  onPriority,
  onAssignee,
  onDue,
}: {
  status: Status;
  priority: number;
  assignee: Parameters<typeof AssigneePicker>[0]['value'];
  due?: string;
  projectId: Id<'projects'>;
  folderId?: Id<'folders'>;
  disabled?: boolean;
  askBeforeRun?: boolean;
  onStatus: (status: Status) => void;
  onPriority: (priority: number) => void;
  onAssignee: (id: Id<'members'> | null) => void;
  /** Empty when the date is taken off. */
  onDue: (date: string) => void;
}) {
  const me = useContext(WorkspaceContext)?.me._id;
  const closed = isClosed(status);
  const due = dueDate ? dueWords(dueDate, closed) : undefined;
  const mine = !!assignee && assignee._id === me;
  return (
    <p className="issue-say">
      <StatusPicker value={status} disabled={disabled} face={word(STATUS[status].label)} onChange={onStatus} />
      {', '}
      <PriorityPicker value={priority} disabled={disabled} face={word(priorityWords(priorityOf(priority)))} onChange={onPriority} />
      {'. '}
      <AssigneePicker
        projectId={projectId}
        folderId={folderId}
        value={assignee}
        disabled={disabled}
        askBeforeRun={askBeforeRun}
        face={word(assignee ? (mine ? 'You' : aiName(assignee.name)) : 'Nobody')}
        onChange={onAssignee}
      />
      {closed ? ' had it' : mine ? ' have it' : ' has it'}
      {!assignee && !closed && ' yet'}
      {!due ? ', ' : due.overdue ? ', overdue since ' : closed ? ', was due ' : ', due '}
      <span data-overdue={due?.overdue || undefined}>
        <DateField
          word={due ? due.text.replace(/^overdue /, '') : 'no due date'}
          className="issue-word"
          value={dueDate ?? ''}
          disabled={disabled}
          onChange={onDue}
          placeholder="No due date"
          aria-label="Due date"
        />
      </span>
      .
    </p>
  );
}
