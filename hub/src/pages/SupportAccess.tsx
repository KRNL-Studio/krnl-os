import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api, type Id } from '../../shared/api';
import { OptionSelect } from '@/components/OptionSelect';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { ListSkeleton } from '@/components/ui/skeleton';
import { errorText } from '@/lib/errors';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { SettingsGroup, SettingsRow } from './SettingsSection';

const NOTICES = [
  { value: 'daily', label: 'Once a day' },
  { value: 'each', label: 'Every time' },
  { value: 'off', label: 'Never' },
];

const time = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function SupportAccess() {
  const w = useWorkspace();
  const workspaceId = w.workspace._id;
  const data = useQuery(api.support.status, { workspaceId });
  const stop = useMutation(api.support.stop);
  const setNotices = useMutation(api.support.setNotices);
  const [asking, ask] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expired, expire] = useState<number>();
  const until = data?.permission?.until;
  const now = data?.now;
  useEffect(() => {
    if (!until || !now) return;
    const timer = setTimeout(() => expire(until), Math.max(0, until - now));
    return () => clearTimeout(timer);
  }, [until, now]);
  if (!data) return <ListSkeleton rows={1} />;
  const current = until === expired ? null : data.permission;
  const why = isAdmin(w) ? undefined : 'Only an owner or admin can change visits.';
  const projects = current?.all
    ? 'Every project from the day you allowed it'
    : current?.projects
        .map((id) => w.projects.find(({ project }) => project._id === id)?.project.name ?? 'Unavailable project')
        .join(', ');
  async function end() {
    setBusy(true);
    try {
      await stop({ workspaceId });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function choose(notices: 'each' | 'daily' | 'off') {
    setBusy(true);
    try {
      await setNotices({ workspaceId, notices });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <SettingsGroup title="Help from KRNL Studio">
      {current ? (
        <SettingsRow
          wide
          title={`Until ${time(current.until)}`}
          description={`${current.edit ? 'Look and change' : 'Look only'} · ${projects}`}
        >
          <Button variant="secondary" requiresServer disabled={busy} why={why} onClick={() => void end()}>
            Stop now
          </Button>
        </SettingsRow>
      ) : (
        <SettingsRow wide title="Nobody at KRNL Studio opens this workspace unless you allow it.">
          <Button variant="secondary" why={why} onClick={() => ask(true)}>
            Allow a visit
          </Button>
        </SettingsRow>
      )}
      <SettingsRow
        title="Inbox notices"
        htmlFor="machine-notices"
        description="When KRNL Studio opens the machine this workspace runs on, to update it for example. Every visit is listed here, whatever you choose."
      >
        <OptionSelect
          id="machine-notices"
          value={data.notices}
          disabled={!!why || busy}
          onChange={(notices) => void choose(notices as typeof data.notices)}
          options={NOTICES}
        />
      </SettingsRow>
      {data.visits.map((visit) => (
        <SettingsRow
          key={visit.id}
          wide
          title={<span className="whitespace-pre-wrap wrap-anywhere">{visit.reason}</span>}
          description={`${time(visit.when)} · ${visit.until ? time(visit.until) : 'Still open'}`}
        >
          {!!visit.changes?.length && (
            <Button variant="link" render={<Link to={`/w/${workspaceId}/history/support?visit=${visit.id}`} />}>
              See changes in History
            </Button>
          )}
        </SettingsRow>
      ))}
      {asking && <Permission close={() => ask(false)} />}
    </SettingsGroup>
  );
}

function Permission({ close }: { close: () => void }) {
  const w = useWorkspace();
  const allow = useMutation(api.support.allow);
  const [days, setDays] = useState('1');
  const [level, setLevel] = useState('view');
  const [all, setAll] = useState(false);
  const [projects, setProjects] = useState<Id<'projects'>[]>([]);
  const [busy, setBusy] = useState(false);
  const choices = w.projects.filter(({ project }) => project.status !== 'archived' && !project.deletingAt);
  async function save() {
    setBusy(true);
    try {
      await allow({
        workspaceId: w.workspace._id,
        days: Number(days) as 1 | 3 | 7,
        edit: level === 'edit',
        all,
        projects: all ? [] : projects,
      });
      close();
    } catch (e) {
      toast.error(errorText(e));
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogContent data-guard size="md">
        <DialogHeader>
          <DialogTitle>Allow a visit</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4">
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor="visit-days">How long</Label>
            <OptionSelect
              id="visit-days"
              value={days}
              onChange={setDays}
              options={['1', '3', '7'].map((value) => ({ value, label: value === '1' ? '1 day' : `${value} days` }))}
            />
          </div>
          <div className="flex items-center justify-between gap-4">
            <Label htmlFor="visit-level">What KRNL Studio can do</Label>
            <OptionSelect
              id="visit-level"
              value={level}
              onChange={setLevel}
              options={[
                { value: 'view', label: 'Look only' },
                { value: 'edit', label: 'Look and change' },
              ]}
            />
          </div>
          <fieldset className="min-w-0">
            <legend className="type-label">Projects</legend>
            <Label className="min-h-11 gap-3">
              <Checkbox checked={all} onCheckedChange={setAll} />
              All current projects
            </Label>
            {!all &&
              choices.map(({ project: p }) => (
                <Label key={p._id} className="min-h-11 gap-3 wrap-anywhere">
                  <Checkbox
                    checked={projects.includes(p._id)}
                    onCheckedChange={(on) =>
                      setProjects(on ? [...projects, p._id] : projects.filter((x) => x !== p._id))
                    }
                  />
                  {p.name}
                </Label>
              ))}
          </fieldset>
          <p className="text-xs text-muted-foreground">
            Private messages, restricted folders, workspace settings and devices stay closed.
          </p>
        </div>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button
            requiresServer
            disabled={busy}
            why={!choices.length || (!all && !projects.length) ? 'Choose at least one project.' : undefined}
            onClick={() => void save()}
          >
            Allow a visit
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
