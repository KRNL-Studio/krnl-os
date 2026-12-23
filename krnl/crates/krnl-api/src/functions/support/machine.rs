//! A best-effort record. Root can avoid it and a session between samples can be missed.
//! Read only process names, parent ids and start ticks. Never inspect command lines.
use super::*;
use crate::{hosted::provisioning::WORKSPACE_ROW, App};
use std::{collections::BTreeSet, fs, io, sync::Arc, time::Duration};
const NOTICE: &str = "Someone at KRNL Studio opened the machine this workspace runs on";
type Sessions = BTreeSet<String>;
trait Processes {
    fn sessions(&self) -> io::Result<Sessions>;
}
struct Proc;
fn process(stat: &str) -> Option<(&str, &str, &str, &str)> {
    let (pid, rest) = stat.split_once(" (")?;
    let (name, fields) = rest.rsplit_once(") ")?;
    let mut fields = fields.split_whitespace();
    let parent = fields.nth(1)?;
    let ticks = fields.nth(17)?;
    Some((pid, name, parent, ticks))
}
fn children(boot: &str, stats: &[String]) -> Sessions {
    let servers: BTreeSet<_> =
        stats.iter().filter_map(|s| process(s)).filter(|(_, name, _, _)| *name == "hallpass").map(|p| p.0).collect();
    stats
        .iter()
        .filter_map(|s| process(s))
        .filter(|p| servers.contains(p.2))
        .map(|p| format!("{boot}:{}:{}", p.0, p.3))
        .collect()
}
impl Processes for Proc {
    fn sessions(&self) -> io::Result<Sessions> {
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
        let mut stats = vec![];
        for entry in fs::read_dir("/proc")? {
            let entry = entry?;
            if entry.file_name().to_string_lossy().parse::<u32>().is_ok() {
                match fs::read_to_string(entry.path().join("stat")) {
                    Ok(stat) => stats.push(stat),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                    Err(e) => return Err(e),
                }
            }
        }
        Ok(children(boot.trim(), &stats))
    }
}

fn sample(app: &App, source: &impl Processes, previous: &mut Option<Sessions>, now: f64) -> anyhow::Result<()> {
    if app.provisioned_workspace.is_none() || app.read_only() {
        return Ok(());
    }
    let current = source.sessions()?;
    if previous.as_ref() == Some(&current) {
        return Ok(());
    }
    visitor::write(app, |w| {
        let ws: String = w
            .conn()
            .query_row("SELECT value FROM meta WHERE key=?1", [WORKSPACE_ROW], |r| r.get(0))
            .map_err(anyhow::Error::from)?;
        let mut opened = current.clone();
        for d in take(
            w.scan(TABLE, &[("workspaceId", json!(ws)), ("kind", json!("machine"))], Order::Desc, None)?,
            usize::MAX,
            |d| !d.contains_key("end"),
        ) {
            if !opened.remove(str_of(&d, "process")) {
                w.patch(TABLE, id(&d), fields(json!({"end":now})))?;
            }
        }
        for process in opened {
            w.insert(
                TABLE,
                fields(json!({"workspaceId":ws,"kind":"machine","process":process,"reason":NOTICE,"when":now})),
            )?;
            notify(w, &ws, NOTICE, "")?;
        }
        Ok(Value::Null)
    })?;
    *previous = Some(current);
    Ok(())
}

pub(crate) fn monitor(app: &Arc<App>) {
    if !cfg!(target_os = "linux") || app.provisioned_workspace.is_none() {
        return;
    }
    let worker = app.clone();
    app.shutdown.track(tokio::spawn(async move {
        let mut previous = None;
        let mut ticks = tokio::time::interval(Duration::from_secs(10));
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {_=worker.shutdown.signaled()=>break,_=ticks.tick()=>{}}
            let app = worker.clone();
            previous = tokio::task::spawn_blocking(move || {
                let _work = app.shutdown.blocking_work();
                if sample(&app, &Proc, &mut previous, now_ms()).is_err() {
                    tracing::warn!("Could not record machine visits");
                }
                previous
            })
            .await
            .unwrap_or_default();
        }
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    struct List(Sessions);
    impl Processes for List {
        fn sessions(&self) -> io::Result<Sessions> {
            Ok(self.0.clone())
        }
    }
    #[test]
    fn one_visit_per_direct_child_even_across_a_restart() {
        let mut world = super::super::tests::cloud();
        let stat = |pid, name, parent| format!("{pid} ({name}) S {parent} {} 30", "0 ".repeat(17));
        let stats = [stat(10, "hallpass", 1), stat(11, "sh", 10), stat(12, "ls", 11), stat(13, "other", 1)];
        let found = children("boot", &stats);
        assert_eq!(found, Sessions::from(["boot:11:30".into()]));
        let mut previous = None;
        let source = List(found);
        sample(&world.app, &source, &mut previous, 1.0).unwrap();
        sample(&world.app, &source, &mut previous, 2.0).unwrap();
        sample(&world.app, &source, &mut None, 3.0).unwrap();
        sample(&world.app, &List(Sessions::new()), &mut previous, 4.0).unwrap();
        let visits = world.ok(&world.owner, "support:status", json!({"workspaceId":world.ws}))["visits"].clone();
        assert_eq!(visits.as_array().unwrap().len(), 1);
        assert_eq!(visits[0]["when"], 1.0);
        assert_eq!(visits[0]["until"], 4.0);
        Arc::get_mut(&mut world.app).unwrap().set_provisioned_workspace(None);
        sample(&world.app, &source, &mut previous, 5.0).unwrap();
        assert_eq!(previous, Some(Sessions::new()));
    }
}
