//! A person's spaces as this control plane knows them, and the way into one. No core is asked here.
use super::*;

/// One of a person's spaces.
#[derive(Clone)]
pub(super) struct Place {
    pub space: Space,
    pub role: String,
    pub state: &'static str,
    /// What waited for them when it went to sleep: unread, waiting, and when that was.
    pub count: Option<(i64, i64, i64)>,
    /// Whether its person lets this AI in.
    pub on: bool,
}

/// Every space of `account`, their own first. `connection` is the AI that asks, if one does.
pub(super) fn places(
    conn: &Connection,
    base_domain: &str,
    account: &str,
    connection: Option<&str>,
    at: i64,
) -> Result<Vec<Place>> {
    let mut stmt = conn.prepare_cached(
        "SELECT w.id, coalesce(w.name_now, w.display_name), w.plan, w.slug, w.owner_id = ?1, p.role,
                r.sleep_step IS NOT NULL, coalesce(w.access_state = 'suspended' OR w.billing_access_until <= ?3, 0),
                c.unread, c.waiting, c.counted_at, s.off_at IS NOT NULL, p.pending_core IS NOT NULL
           FROM workspaces w
           JOIN resources r ON r.workspace_id = w.id
           LEFT JOIN cloud_people p ON p.workspace = w.id AND p.account = ?1
           LEFT JOIN space_counts c ON c.workspace = w.id AND c.account = ?1
           LEFT JOIN ai_spaces s ON s.workspace = w.id AND s.connection = ?2
          WHERE w.id IN (SELECT id FROM workspaces WHERE owner_id = ?1
                         UNION SELECT workspace FROM cloud_people WHERE account = ?1 AND state = 'active')
            AND w.slug IS NOT NULL AND w.access_state IN ('active', 'suspended')
            AND (r.provision_step IS NULL OR r.provision_step = 'complete')
          ORDER BY w.owner_id <> ?1, w.created_at, w.id",
    )?;
    let mut rows = stmt.query(params![account, connection, at])?;
    let mut out = vec![];
    while let Some(row) = rows.next()? {
        let (id, name): (String, String) = (row.get(0)?, row.get(1)?);
        if people::revision(conn, &id, account, at)?.is_none() {
            continue;
        }
        let (owned, asleep, ended, off): (bool, bool, bool, bool) =
            (row.get(4)?, row.get(6)?, row.get(7)?, row.get(11)?);
        let role = if owned { "owner".into() } else { row.get::<_, String>(5)? };
        let kind = match (role.as_str(), row.get::<_, String>(2)?.as_str()) {
            ("guest", _) => SpaceKind::Shared,
            ("owner", "solo") => SpaceKind::Personal,
            _ => SpaceKind::Team,
        };
        let settling: bool = row.get(12)?;
        let state = if ended {
            "suspended"
        } else if settling || gateway::routed(conn, &id)?.is_none() {
            "slow"
        } else if asleep {
            "asleep"
        } else {
            "ready"
        };
        let closed = match state {
            _ if off => Some(krnl_mcp::switched_off(&name)),
            "suspended" => Some(paused(&name)),
            "slow" => Some(format!("\"{name}\" is not answering.")),
            _ => None,
        };
        let count = match row.get::<_, Option<i64>>(10)? {
            Some(at) => Some((row.get(8)?, row.get(9)?, at)),
            None => None,
        };
        let address = format!("https://{}.{base_domain}", row.get::<_, String>(3)?);
        out.push(Place {
            space: Space { id, name, kind, asleep: state == "asleep", closed, address },
            role,
            state,
            count,
            on: !off,
        });
    }
    Ok(out)
}

/// Who a call is by. An AI's person may also ask about one of their AIs, which is then not asking.
#[derive(Clone)]
pub(super) enum By {
    Ai(String),
    Person {
        about: Option<String>,
    },
    /// The person, about an AI that is still on its way here (moving.rs).
    Moving(String),
}

/// One person's way into one space, for one call. Losing access closes it (gateway.rs `disconnect_person`).
pub(super) struct Way {
    pub target: Target,
    pub subject: String,
    pub revision: i64,
    pub ai: Option<StatedAi>,
    pub about: Option<StatedAi>,
    pub guard: ConnectionGuard,
    pub using: Option<InUse>,
}

impl Way {
    pub fn asleep(&self) -> bool {
        self.using.as_ref().is_some_and(|using| using.asleep)
    }
}

/// Look everything up again for one call, under the lock that each removal, switch and sleep takes too.
pub(super) fn way_in(
    conn: &Connection,
    state: &Dashboard,
    account: &str,
    workspace: &str,
    by: &By,
    at: i64,
) -> Result<std::result::Result<Way, Shut>> {
    let Some(revision) = people::revision(conn, workspace, account, at)? else { return Ok(Err(Shut::Gone)) };
    let Some(target) = gateway::routed(conn, workspace)? else {
        let ended = "SELECT access_state = 'suspended' OR billing_access_until <= ?2 FROM workspaces WHERE id = ?1";
        let ended = conn.query_row(ended, params![workspace, at], |r| r.get::<_, Option<bool>>(0))?;
        return Ok(Err(if ended == Some(true) { Shut::Suspended } else { Shut::Slow(false) }));
    };
    // The core has yet to hear of a change to their access.
    let settling = "SELECT EXISTS (SELECT 1 FROM cloud_people WHERE workspace = ?1 AND account = ?2
                     AND pending_core IS NOT NULL)";
    if conn.query_row(settling, [workspace, account], |r| r.get(0))? {
        return Ok(Err(Shut::Slow(false)));
    }
    let subject = conn.query_row("SELECT workos_subject FROM accounts WHERE id = ?1", [account], |r| r.get(0))?;
    let mut lines = vec![account.to_owned()];
    let (mut ai, mut about) = (None, None);
    match by {
        By::Ai(connection) => {
            lines.push(line_of(connection));
            let Some((stated, off)) = stated(conn, connection, account, workspace, false)? else {
                return Ok(Err(Shut::Ended));
            };
            if off {
                return Ok(Err(Shut::Off));
            }
            conn.execute(
                "INSERT INTO ai_spaces (connection, workspace) VALUES (?1, ?2) ON CONFLICT DO NOTHING",
                [connection.as_str(), workspace],
            )?;
            ai = Some(stated);
        }
        By::Person { about: Some(connection) } => {
            let Some((stated, _)) = stated(conn, connection, account, workspace, false)? else {
                return Ok(Err(Shut::Ended));
            };
            about = Some(stated);
        }
        By::Moving(connection) => about = stated(conn, connection, account, workspace, true)?.map(|(ai, _)| ai),
        By::Person { about: None } => {}
    }
    let using = state.provisioning.as_ref().map(|w| w.power.enter(conn, workspace)).transpose()?;
    let guard = state.gateway.track_people(&target.id, target.generation, lines);
    Ok(Ok(Way { target, subject, revision, ai, about, guard, using }))
}

/// A connection of this person as its statement names it in one space, and whether it is off there. `any`: also
/// one that has ended, or is not here yet.
pub(super) fn stated(
    conn: &Connection,
    connection: &str,
    account: &str,
    workspace: &str,
    any: bool,
) -> Result<Option<(StatedAi, bool)>> {
    let row = conn
        .query_row(
            "SELECT c.name, a.write, a.settings, coalesce(s.turn, 1), s.off_at IS NOT NULL, c.id
               FROM ai_connections a JOIN ai_clients c ON c.id = a.client
               LEFT JOIN ai_spaces s ON s.connection = a.id AND s.workspace = ?3
              WHERE a.id = ?1 AND a.account = ?2 AND (?4 OR a.ended_at IS NULL AND a.ready_at IS NOT NULL)",
            params![connection, account, workspace, any],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, bool>(4)?,
                    r.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((name, write, settings, turn, off, client)) = row else { return Ok(None) };
    let settings = settings.map(|s| serde_json::from_str(&s)).transpose()?;
    Ok(Some((StatedAi { id: connection.to_owned(), turn, client, name, write, settings }, off)))
}

/// Keep what a core said waits for each person as it went to sleep. Someone it does not name has nothing. None:
/// it did not say, so nothing is known.
pub(crate) fn keep_counts(
    conn: &Connection,
    workspace: &str,
    waiting: Option<&[krnl_api::hosted::provisioning::Waiting]>,
    at: i64,
) -> Result<()> {
    conn.execute("DELETE FROM space_counts WHERE workspace = ?1", [workspace])?;
    let Some(waiting) = waiting else { return Ok(()) };
    for one in waiting {
        conn.execute(
            "INSERT INTO space_counts (workspace, account, unread, waiting, counted_at)
             SELECT ?1, id, ?3, ?4, ?5 FROM accounts WHERE workos_subject = ?2",
            params![workspace, one.sub, one.unread, one.waiting, at],
        )?;
    }
    // Zero for the rest: it is known that nothing waits, not unknown.
    conn.execute(
        "INSERT INTO space_counts (workspace, account, unread, waiting, counted_at)
         SELECT ?1, a, 0, 0, ?2 FROM (SELECT owner_id AS a FROM workspaces WHERE id = ?1
                UNION SELECT account FROM cloud_people WHERE workspace = ?1 AND state = 'active') WHERE true
         ON CONFLICT DO NOTHING",
        params![workspace, at],
    )?;
    Ok(())
}
