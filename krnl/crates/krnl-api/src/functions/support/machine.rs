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

/// Tell the owners and admins as the workspace chose. By the day, the first visit makes the item and the others in the
/// 24 hours after it are counted on that same item, which stays read or done if it was. Answers the items this visit made.
fn tell(w: &Write, ws: &str, now: f64) -> AppResult<Vec<String>> {
    match notices(w, ws)? {
        Notices::Off => return Ok(vec![]),
        Notices::Each => return notify(w, ws, NOTICE, ""),
        Notices::Daily => {}
    }
    let machine = [("workspaceId", json!(ws)), ("kind", json!("machine"))];
    let today = take(w.scan(TABLE, &machine, Order::Desc, None)?, usize::MAX, |d| {
        d["when"].as_f64().is_some_and(|when| when > now - DAY)
    });
    let told = |d: &Doc| d.get("told").and_then(Value::as_array).cloned().unwrap_or_default();
    if let Some(first) = today.iter().position(|d| !told(d).is_empty()) {
        // The one that made the item, those since, and this one.
        let title = format!("{NOTICE}, {} times in a day", first + 2);
        for item in told(&today[first]).iter().filter_map(Value::as_str) {
            if w.get(Table::Notifications, item)?.is_some() {
                w.patch(Table::Notifications, item, fields(json!({ "title": title })))?;
            }
        }
        return Ok(vec![]);
    }
    notify(w, ws, NOTICE, "")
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
            let mut visit =
                fields(json!({"workspaceId":ws,"kind":"machine","process":process,"reason":NOTICE,"when":now}));
            let told = tell(w, &ws, now)?;
            // Only an item that later visits are to be counted on is kept.
            if !told.is_empty() && notices(w, &ws)? == Notices::Daily {
                visit.insert("told".into(), json!(told));
            }
            w.insert(TABLE, visit)?;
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

    #[test]
    fn the_inbox_tells_of_visits_by_the_day_each_or_not_at_all() {
        let world = super::super::tests::cloud();
        let ws = json!({"workspaceId":world.ws});
        let mut previous = None;
        let mut visit = |n: u32, at: f64| {
            sample(&world.app, &List(Sessions::from([format!("boot:{n}:1")])), &mut previous, at).unwrap();
        };
        let titles = || -> Vec<String> {
            let items = world.ok(&world.owner, "inbox:list", ws.clone());
            items.as_array().unwrap().iter().map(|i| i["n"]["title"].as_str().unwrap().to_owned()).collect()
        };
        let choose = |how: &str| {
            world.ok(&world.owner, "support:setNotices", json!({"workspaceId":world.ws,"notices":how}));
            assert_eq!(world.ok(&world.owner, "support:status", ws.clone())["notices"], how);
        };
        assert_eq!(world.ok(&world.owner, "support:status", ws.clone())["notices"], "daily");
        visit(1, 1000.0);
        assert_eq!(titles(), [NOTICE]);
        let item = world.ok(&world.owner, "inbox:list", ws.clone())[0]["n"].clone();
        assert_eq!(item["visits"], true, "it opens the list of visits");
        world.ok(&world.owner, "inbox:markRead", json!({"id":item["_id"]}));
        visit(2, 2000.0);
        visit(3, 3000.0);
        assert_eq!(titles(), [format!("{NOTICE}, 3 times in a day")]);
        assert_eq!(world.ok(&world.owner, "inbox:unreadCount", ws.clone()), 0, "a counted visit does not ask again");
        // A day after the first, there is a new item.
        visit(4, 1000.0 + DAY);
        assert_eq!(titles().len(), 2);
        choose("each");
        visit(5, 1001.0 + DAY);
        visit(6, 1002.0 + DAY);
        assert_eq!(titles().len(), 4);
        choose("off");
        visit(7, 1003.0 + DAY);
        assert_eq!(titles().len(), 4);
        let visits = world.ok(&world.owner, "support:status", ws.clone())["visits"].clone();
        assert_eq!(visits.as_array().unwrap().len(), 7, "every visit stays in the list");
        assert!(!visits.to_string().contains("told"));
        let (member, _) = world.join("member");
        let ask = json!({"workspaceId":world.ws,"notices":"each"});
        assert!(world.call(&member, "support:setNotices", ask).is_err());
        assert!(world.call(&world.owner, "support:setNotices", json!({"workspaceId":world.ws,"notices":"x"})).is_err());
    }
}
