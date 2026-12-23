use super::*;
use crate::gateway::browser::Credentials;

const AT: i64 = 1_900_000_000;
const WS: &str = "00000000-0000-0000-0000-000000000042";

fn setup() -> (tempfile::TempDir, ControlDb, Target, Actor) {
    fixture(true)
}

fn fixture(team: bool) -> (tempfile::TempDir, ControlDb, Target, Actor) {
    let temp = tempfile::tempdir().unwrap();
    let db = ControlDb::open(&temp.path().join("people.db"), &[8; 32]).unwrap();
    let (team, owner) = db
        .with_connection(|c| {
            let account = db::ensure_account(c, "user_owner", Some("owner@example.test"), AT)?;
            c.execute(
                "INSERT INTO workspaces(id,slug,display_name,owner_id,plan,seats,region,access_state,
             billing_state,observed_state,generation,created_at,billing_access_until,workos_org_id)
             VALUES (?,'team','Team',?,?,?,'sin','active','paid','ready',1,?,4102444800,?)",
                params![
                    WS,
                    account,
                    if team { "team" } else { "solo" },
                    if team { 2 } else { 1 },
                    AT,
                    team.then_some("org_team")
                ],
            )?;
            c.execute(
                "INSERT INTO resources(workspace_id,upstream_addr,provision_step,provision_generation)
             VALUES (?,'127.0.0.1:8080','complete',1)",
                [WS],
            )?;
            Ok((gateway::routed(c, WS)?.unwrap(), Actor { account, revision: 0 }))
        })
        .unwrap();
    (temp, db, team, owner)
}

fn selection(role: &str) -> Vec<String> {
    if role == "guest" {
        vec!["launch".into()]
    } else {
        vec![]
    }
}

fn invite(who: &str, role: &str) -> Change {
    Change::Invite {
        email: format!("{who}@example.test"),
        role: role.into(),
        member: None,
        projects: selection(role),
        level: None,
        core: Core::default(),
    }
}

fn make(id: &str, role: &str) -> Change {
    Change::Role { id: id.into(), role: role.into(), projects: selection(role), level: None, core: Core::default() }
}

#[test]
fn concurrent_invitations_reserve_the_last_seat_once() {
    let (dir, db, team, owner) = setup();
    let second = ControlDb::open(&dir.path().join("people.db"), &[8; 32]).unwrap();
    let barrier = std::sync::Barrier::new(2);
    let results = std::thread::scope(|scope| {
        let run = |db: &ControlDb, name: &str| {
            db.with_connection(|c| {
                barrier.wait();
                change(c, &team, &owner, invite(name, "member"), AT)
            })
            .unwrap()
        };
        let a = scope.spawn(move || run(&db, "a"));
        let b = run(&second, "b");
        [a.join().unwrap(), b]
    });
    assert_eq!(results.iter().filter(|r| matches!(r, Effect::Sent { .. })).count(), 1);
    assert_eq!(results.iter().filter(|r| matches!(r, Effect::Refused(FULL))).count(), 1);
}

#[test]
fn a_removal_can_release_only_one_place_to_concurrent_invitations() {
    let (dir, db, team, owner) = setup();
    let connect = || ControlDb::open(&dir.path().join("people.db"), &[8; 32]).unwrap();
    let first = connect();
    let second = connect();
    let id = db
        .with_connection(|c| {
            let Effect::Sent { id, secret, .. } = change(c, &team, &owner, invite("old", "member"), AT)? else {
                panic!()
            };
            assert!(claim(c, invites::digest(&secret).unwrap(), "user_old", "old@example.test", AT)?.is_some());
            c.execute("UPDATE cloud_people SET state='active',confirmed_until=?", [AT + 90])?;
            assert_eq!(occupied(c, WS, AT)?, (2, 2));
            Ok(id)
        })
        .unwrap();
    let barrier = std::sync::Barrier::new(3);
    let results = std::thread::scope(|scope| {
        let run = |db: &ControlDb, action| {
            db.with_connection(|c| {
                barrier.wait();
                change(c, &team, &owner, action, AT)
            })
            .unwrap()
        };
        let a = scope.spawn(move || run(&first, invite("a", "member")));
        let b = scope.spawn(move || run(&second, invite("b", "member")));
        assert!(matches!(run(&db, Change::Remove { id }), Effect::Apply { .. }));
        [a.join().unwrap(), b.join().unwrap()]
    });
    let sent = results.iter().filter(|r| matches!(r, Effect::Sent { .. })).count();
    assert!(sent <= 1);
    assert!(results.iter().all(|r| matches!(r, Effect::Sent { .. } | Effect::Refused(FULL))));
    db.with_connection(|c| {
        // Both writers may have run before removal. The next one then gets the place.
        if sent == 0 {
            assert!(matches!(change(c, &team, &owner, invite("c", "member"), AT)?, Effect::Sent { .. }));
        }
        assert!(matches!(change(c, &team, &owner, invite("d", "member"), AT)?, Effect::Refused(FULL)));
        assert_eq!(occupied(c, WS, AT)?, (2, 2));
        assert_eq!(
            c.query_row("SELECT count(*) FROM cloud_people WHERE state='pending'", [], |r| r.get::<_, i64>(0))?,
            1
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn suspension_blocks_acceptance_without_spending_or_releasing_the_reservation() {
    let (_dir, db, team, owner) = setup();
    db.with_connection(|c| {
        let Effect::Sent { secret, .. } = change(c, &team, &owner, invite("rae", "member"), AT)? else { panic!() };
        let digest = invites::digest(&secret).unwrap();
        let expires = AT + 7 * 24 * 60 * 60;
        assert_eq!(occupied(c, WS, expires - 1)?, (2, 2));
        assert_eq!(occupied(c, WS, expires)?, (2, 1));
        c.execute("UPDATE workspaces SET access_state='suspended'", [])?;
        let accept = |c: &mut Connection| claim(c, digest, "user_rae", "rae@example.test", AT + 1);
        assert!(accept(c)?.is_none());
        assert_eq!(occupied(c, WS, AT + 1)?, (2, 2));
        c.execute("UPDATE workspaces SET access_state='active'", [])?;
        assert!(matches!(change(c, &team, &owner, invite("extra", "member"), AT + 1)?, Effect::Refused(FULL)));
        assert!(accept(c)?.is_some());
        assert!(accept(c)?.is_none());
        assert_eq!(occupied(c, WS, AT + 1)?, (2, 2));
        Ok(())
    })
    .unwrap();
}

#[test]
fn invitation_expiry_revocation_role_checks_and_billing_share_the_same_gate() {
    let (_dir, db, target, owner) = setup();
    db.with_connection(|c| {
        let send = |c: &mut Connection, who: &str, role: &str| {
            let Effect::Sent { id, secret, .. } = change(c, &target, &owner, invite(who, role), AT).unwrap() else {
                panic!()
            };
            (id, invites::digest(&secret).unwrap())
        };
        let (id, secret) = send(c, "first", "member");
        assert!(matches!(change(c, &target, &owner, invite("extra", "member"), AT)?, Effect::Refused(FULL)));
        assert!(claim(c, secret, "user_first", "first@example.test", AT + INVITATION_SECS)?.is_none());
        assert_eq!(occupied(c, WS, AT + INVITATION_SECS)?, (2, 1));
        change(c, &target, &owner, Change::Remove { id }, AT)?;
        assert!(claim(c, secret, "user_first", "first@example.test", AT)?.is_none());
        let (id, secret) = send(c, "second", "guest");
        assert!(claim(c, secret, "user_wrong", "wrong@example.test", AT)?.is_none());
        assert!(claim(c, secret, "user_second", "second@example.test", AT)?.is_some());
        assert!(claim(c, secret, "user_second", "second@example.test", AT)?.is_none());
        let account = db::ensure_account(c, "user_second", Some("second@example.test"), AT)?;
        c.execute("UPDATE cloud_people SET state='active',confirmed_until=?", [AT + 90])?;
        let actor = Actor { account: account.clone(), revision: revision(c, WS, &account, AT)?.unwrap() };
        assert!(roster(c, &target, &actor, AT)?.is_none());
        let role = |role: &str| make(&id, role);
        assert!(matches!(change(c, &target, &actor, role("admin"), AT)?, Effect::Refused(_)));
        assert!(matches!(change(c, &target, &owner, role("owner"), AT)?, Effect::Refused(_)));
        assert!(matches!(change(c, &target, &owner, role("admin"), AT)?, Effect::Apply { .. }));
        c.execute("UPDATE cloud_people SET state='active'", [])?;
        let admin = Actor { account: account.clone(), revision: revision(c, WS, &account, AT)?.unwrap() };
        assert_eq!(occupied(c, WS, AT)?, (2, 2));
        assert!(matches!(change(c, &target, &admin, role("member"), AT)?, Effect::Refused(_)));
        assert!(matches!(
            change(c, &target, &admin, Change::Remove { id: owner.account.clone() }, AT)?,
            Effect::Refused(_)
        ));
        assert!(matches!(change(c, &target, &admin, invite("visitor", "guest"), AT)?, Effect::Sent { .. }));
        assert!(matches!(change(c, &target, &owner, role("guest"), AT)?, Effect::Apply { .. }));
        c.execute("UPDATE cloud_people SET state='active' WHERE account IS NOT NULL", [])?;
        send(c, "last", "member");
        assert!(matches!(change(c, &target, &owner, role("member"), AT)?, Effect::Refused(FULL)));
        c.execute("UPDATE workspaces SET billing_state='comp'", [])?;
        for action in [role("member"), invite("add", "member")] {
            assert!(matches!(change(c, &target, &owner, action, AT)?, Effect::Refused(COMP_FULL)));
        }
        assert!(COMP_FULL.contains("support@krnl.studio"));
        assert_eq!(occupied(c, WS, AT)?, (2, 2));
        c.execute("UPDATE workspaces SET billing_access_until=1", [])?;
        assert!(gateway::routed(c, WS)?.is_none());
        assert!(roster(c, &target, &owner, AT)?.is_none());
        for state in ["suspended", "deleted"] {
            c.execute("UPDATE workspaces SET access_state=?,billing_access_until=4102444800", [state])?;
            assert!(gateway::routed(c, WS)?.is_none());
        }
        Ok(())
    })
    .unwrap();
}

#[test]
fn an_open_trial_has_up_to_three_seats_and_every_guest_place() {
    let (_dir, db, target, owner) = setup();
    db.with_connection(|c| {
        let state = |c: &Connection, state: &str, seats: u32| {
            c.execute("UPDATE workspaces SET billing_state=?, seats=?", params![state, seats]).unwrap();
        };
        // Two were asked for, so two is what the trial has.
        state(c, "open_trial", 2);
        assert!(matches!(change(c, &target, &owner, invite("first", "member"), AT)?, Effect::Sent { .. }));
        assert_eq!(occupied(c, WS, AT)?, (2, 2));
        assert!(matches!(change(c, &target, &owner, invite("second", "member"), AT)?, Effect::Refused(FULL)));
        state(c, "open_trial", 5);
        assert!(matches!(change(c, &target, &owner, invite("third", "member"), AT)?, Effect::Sent { .. }));
        assert_eq!(occupied(c, WS, AT)?, (3, 3));
        let later = AT + 61;
        assert!(matches!(change(c, &target, &owner, invite("fourth", "member"), later)?, Effect::Refused(TRIAL_FULL)));
        assert!(TRIAL_FULL.contains(&format!("All {TRIAL_TEAM_SEATS} trial seats")));
        assert_eq!(guest_places(c, &target, AT)?["limit"], 50);
        assert!(matches!(change(c, &target, &owner, invite("visitor", "guest"), later)?, Effect::Sent { .. }));
        // With a plan the owner has all five.
        state(c, "trialing", 5);
        assert_eq!(occupied(c, WS, AT)?, (5, 3));
        assert!(matches!(change(c, &target, &owner, invite("fifth", "member"), later)?, Effect::Sent { .. }));
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn confirmation_deadline_cuts_browser_api_tokens_devices_and_streams() {
    let (_dir, db, target, owner) = setup();
    let gw = gateway::Gateway::new(
        gateway::Config::new(
            "krnlcloud.test".into(),
            &"https://app.krnlcloud.test/auth/callback".parse().unwrap(),
            None,
        )
        .unwrap(),
    );
    let account = db.with_connection(|c| db::ensure_account(c, "user_person", None, AT)).unwrap();
    let guard = gw.track_people(WS, 1, vec![account]);
    let other = gw.track_people(WS, 1, vec![owner.account.clone()]);
    let secret = random_token();
    let digest: [u8; 32] = ring::digest::digest(&ring::digest::SHA256, secret.as_bytes()).as_ref().try_into().unwrap();
    let browser = Credentials::read(
        &Request::builder()
            .header(header::COOKIE, format!("__Host-krnl_session={secret}"))
            .body(axum::body::Body::empty())
            .unwrap(),
    );
    let api = Credentials::read(
        &Request::builder()
            .header(header::AUTHORIZATION, format!("Bearer krnls1.{}.123.signature", hex::encode(digest)))
            .body(axum::body::Body::empty())
            .unwrap(),
    );
    db.with_connection(|c| {
        let account = db::ensure_account(c, "user_person", None, AT)?;
        c.execute(
            "INSERT INTO cloud_people(id,workspace,email,role,account,expires,state,revision,confirmed_until)
            VALUES('p',?,'a@example.test','member',?,0,'active',1,?)",
            params![WS, account, AT + 90],
        )?;
        c.execute(
            "INSERT INTO cloud_browsers(digest,workspace,account,revision,expires) VALUES(?,?,?,1,?)",
            params![digest, WS, account, AT + 600],
        )?;
        c.execute(
            "INSERT INTO device_grants
            VALUES('device',zeroblob(32),?,'Desktop',zeroblob(65),'sid',?2,x'00',?3,?3,?2,NULL)",
            params![account, AT + 600, AT],
        )?;
        let sealed = device::Sealed {
            w: WS.into(),
            g: "device".into(),
            revision: 1,
            n: 1,
            t: String::new(),
            profile: None,
            e: AT + 600,
        };
        let check = |at, allowed| {
            assert_eq!(browser.check(c, &target, at).unwrap().is_some(), allowed);
            assert_eq!(api.check(c, &target, at).unwrap().is_some(), allowed);
            assert_eq!(device::grant_actor(c, &sealed, &target, at).unwrap().is_some(), allowed);
            assert_eq!(!db::workspaces(c, &account, None, at).unwrap().is_empty(), allowed);
            assert_eq!(revision(c, WS, &owner.account, at).unwrap(), Some(0));
        };
        check(AT + 89, true);
        check(AT + 90, false);
        sync::expire(c, &gw, AT + 90)?;
        c.execute("UPDATE cloud_people SET revision=2,confirmed_until=?", [AT + 180])?;
        assert!(device::grant_actor(c, &sealed, &target, AT + 91)?.is_none());
        assert!(browser.check(c, &target, AT + 91)?.is_none());
        Ok(())
    })
    .unwrap();
    assert!(futures_util::FutureExt::now_or_never(guard.revoked()).is_some());
    assert!(futures_util::FutureExt::now_or_never(other.revoked()).is_none());
}

/// A guest invitation as a core that takes every level sees it.
fn shared(who: &str, projects: &[&str], level: ShareLevel) -> Change {
    Change::Invite {
        email: format!("{who}@example.test"),
        role: "guest".into(),
        member: None,
        projects: projects.iter().map(|p| p.to_string()).collect(),
        level: Some(level),
        core: Core { levels: true, may_share: false },
    }
}

#[test]
fn a_solo_owner_invites_guests_and_nobody_else() {
    let (_dir, db, target, owner) = fixture(false);
    db.with_connection(|c| {
        assert_eq!(revision(c, WS, &owner.account, AT)?, Some(0));
        assert_eq!(roster(c, &target, &owner, AT)?.unwrap()["guests"], json!({"limit":5,"used":0,"left":5}));
        assert!(matches!(change(c, &target, &owner, invite("sam", "member"), AT)?, Effect::Refused(SOLO)));
        assert!(matches!(change(c, &target, &owner, invite("vera", "guest"), AT)?, Effect::Refused(SOLO_OLD)));
        let open = change(c, &target, &owner, shared("vera", &["launch"], ShareLevel::Edit), AT)?;
        let Effect::Sent { id, secret, .. } = open else { panic!() };
        assert!(claim(c, invites::digest(&secret).unwrap(), "user_vera", "vera@example.test", AT)?.is_some());
        c.execute("UPDATE cloud_people SET state='active',confirmed_until=?", [AT + 90])?;
        // The one seat is the owner's, and a guest cannot take it.
        assert_eq!(occupied(c, WS, AT)?, (1, 1));
        assert!(matches!(change(c, &target, &owner, make(&id, "member"), AT)?, Effect::Refused(SOLO)));
        let vera = db::ensure_account(c, "user_vera", Some("vera@example.test"), AT)?;
        assert_eq!(db::workspaces(c, &vera, None, AT)?.len(), 1);
        assert!(db::workspaces(c, &vera, None, AT + 90)?.is_empty(), "not once the last check is too old");
        let vera = Actor { revision: revision(c, WS, &vera, AT)?.unwrap(), account: vera };
        assert!(roster(c, &target, &vera, AT)?.is_none());
        let friend = shared("friend", &["launch"], ShareLevel::View);
        assert!(matches!(change(c, &target, &vera, friend, AT)?, Effect::Refused(DENIED)));
        Ok(())
    })
    .unwrap();
}

#[test]
fn two_admins_cannot_both_take_the_last_guest_place() {
    for (team, limit) in [(false, 5), (true, 50)] {
        let (dir, db, target, owner) = fixture(team);
        let second = ControlDb::open(&dir.path().join("people.db"), &[8; 32]).unwrap();
        db.with_connection(|c| {
            for i in 0..limit - 1 {
                // Each is in two projects and holds one place.
                c.execute(
                    "INSERT INTO cloud_people(id,workspace,email,role,digest,expires,state,revision,projects)
                     VALUES(?1,?2,?1||'@example.test','guest',randomblob(32),?3,'pending',0,'[\"a\",\"b\"]')",
                    params![format!("g{i}"), WS, AT + 60],
                )?;
            }
            Ok(())
        })
        .unwrap();
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let run = |db: &ControlDb, name: &str| {
                db.with_connection(|c| {
                    barrier.wait();
                    change(c, &target, &owner, shared(name, &["launch"], ShareLevel::View), AT)
                })
                .unwrap()
            };
            let a = scope.spawn(move || run(&db, "a"));
            let b = run(&second, "b");
            [a.join().unwrap(), b]
        });
        assert_eq!(results.iter().filter(|r| matches!(r, Effect::Sent { .. })).count(), 1);
        let full = if team { TEAM_GUESTS_FULL } else { SOLO_GUESTS_FULL };
        assert!(full.contains(&format!("All {limit} guest places")));
        assert_eq!(results.iter().filter(|r| matches!(r, Effect::Refused(m) if *m == full)).count(), 1);
        let db = ControlDb::open(&dir.path().join("people.db"), &[8; 32]).unwrap();
        db.with_connection(|c| {
            let left = |c: &Connection, at| guest_places(c, &target, at).unwrap()["left"].clone();
            assert_eq!(left(c, AT), 0);
            // A place already held takes another project, and one let go is free at once.
            let more =
                shared(if matches!(results[0], Effect::Sent { .. }) { "a" } else { "b" }, &["more"], ShareLevel::Edit);
            assert!(matches!(change(c, &target, &owner, more, AT)?, Effect::Changed));
            assert_eq!(left(c, AT), 0);
            assert!(matches!(change(c, &target, &owner, Change::Remove { id: "g0".into() }, AT)?, Effect::Done));
            assert_eq!(left(c, AT), 1);
            // An invitation that has run out holds nothing.
            assert_eq!(left(c, AT + 60), limit - 1);
            Ok(())
        })
        .unwrap();
    }
}

#[test]
fn a_member_who_cannot_become_a_guest_keeps_their_seat() {
    let (_dir, db, team, owner) = setup();
    db.with_connection(|c| {
        let Effect::Sent { id, secret, .. } = change(c, &team, &owner, invite("sam", "member"), AT)? else { panic!() };
        claim(c, invites::digest(&secret).unwrap(), "user_sam", "sam@example.test", AT)?.unwrap();
        c.execute("UPDATE cloud_people SET state='active',confirmed_until=?", [AT + 90])?;
        for i in 0..TEAM_GUESTS {
            c.execute(
                "INSERT INTO cloud_people(id,workspace,email,role,digest,expires,state,revision)
                 VALUES(?1,?2,?1||'@example.test','guest',randomblob(32),?3,'pending',0)",
                params![format!("g{i}"), WS, AT + 60],
            )?;
        }
        assert!(matches!(change(c, &team, &owner, make(&id, "guest"), AT)?, Effect::Refused(TEAM_GUESTS_FULL)));
        assert_eq!(occupied(c, WS, AT)?, (2, 2));
        Ok(())
    })
    .unwrap();
}

#[test]
fn inviting_does_not_disclose_an_account_or_admit_it_without_the_link() {
    let (_dir, db, team, owner) = setup();
    db.with_connection(|c| {
        let known = db::ensure_account(c, "user_existing", Some("existing@example.test"), AT)?;
        for name in ["existing", "unknown"] {
            assert!(matches!(change(c, &team, &owner, invite(name, "guest"), AT)?, Effect::Sent { .. }));
        }
        assert!(revision(c, WS, &known, AT)?.is_none());
        assert!(db::workspaces(c, &known, None, AT)?.is_empty());
        assert!(db::workspace_status(c, &known, WS, AT)?.is_none());
        Ok(())
    })
    .unwrap();
}

#[test]
fn invitation_cooldown_survives_revocation_and_is_local_to_the_team() {
    let (_dir, db, team, owner) = setup();
    db.with_connection(|c| {
        let Effect::Sent { id, .. } = change(c, &team, &owner, invite("Lee", "guest"), AT)? else { panic!() };
        assert!(matches!(change(c, &team, &owner, Change::Remove { id }, AT)?, Effect::Done));
        let (other, boss) = second_team(c);
        assert!(matches!(change(c, &other, &boss, invite("lee", "member"), AT)?, Effect::Sent { .. }));
        let send = |c: &mut Connection, delta| change(c, &team, &owner, invite("lee", "member"), AT + delta);
        assert!(matches!(send(c, 899)?, Effect::Refused(COOLDOWN)));
        assert!(matches!(send(c, 900)?, Effect::Sent { .. }));
        Ok(())
    })
    .unwrap();
}

#[test]
fn rolling_mail_and_pending_limits_include_guests() {
    let (_dir, db, team, owner) = setup();
    db.with_connection(|c| {
        let send =
            |c: &mut Connection, i, delta| change(c, &team, &owner, invite(&format!("guest{i}"), "guest"), AT + delta);
        let mut ids = Vec::new();
        for i in 0..50 {
            let Effect::Sent { id, .. } = send(c, i, i / 20 * 60)? else { panic!() };
            ids.push(id);
            if i == 19 {
                assert!(matches!(send(c, 20, 59)?, Effect::Refused(_)));
            }
        }
        assert!(matches!(send(c, 50, 180)?, Effect::Refused(TEAM_GUESTS_FULL)));
        assert!(matches!(change(c, &team, &owner, invite("sam", "member"), AT + 180)?, Effect::Refused(PENDING)));
        for (i, id) in ids.into_iter().enumerate() {
            let delta = 180 + (i as i64 / 20) * 60;
            change(c, &team, &owner, Change::Remove { id }, AT + delta)?;
            let Effect::Sent { id, .. } = send(c, 50 + i as i64, delta)? else { panic!() };
            change(c, &team, &owner, Change::Remove { id }, AT + delta)?;
        }
        assert!(matches!(send(c, 100, 86399)?, Effect::Refused(DAILY)));
        assert!(matches!(send(c, 100, 86400)?, Effect::Sent { .. }));
        Ok(())
    })
    .unwrap();
}

#[test]
fn invitations_only_fold_ascii_addresses() {
    assert_eq!(invites::normalise_email("KELVIN@Example.test").as_deref(), Some("kelvin@example.test"));
    assert!(invites::normalise_email("\u{212a}elvin@example.test").is_none());
    assert!(invites::normalise_email("eliás@example.test").is_none());
}

const OTHER: &str = "00000000-0000-0000-0000-000000000043";

fn second_team(c: &Connection) -> (Target, Actor) {
    let account = db::ensure_account(c, "user_rival", Some("rival@example.test"), AT).unwrap();
    c.execute(
        "INSERT INTO workspaces(id,slug,display_name,owner_id,plan,seats,region,access_state,
         billing_state,observed_state,generation,created_at,billing_access_until,workos_org_id)
         VALUES (?,'rival','Rival',?,'team',5,'sin','active','paid','ready',1,?,4102444800,'org_rival')",
        params![OTHER, account, AT],
    )
    .unwrap();
    c.execute(
        "INSERT INTO resources(workspace_id,upstream_addr,provision_step,provision_generation)
         VALUES (?,'127.0.0.1:8081','complete',1)",
        [OTHER],
    )
    .unwrap();
    (gateway::routed(c, OTHER).unwrap().unwrap(), Actor { account, revision: 0 })
}

#[test]
fn one_teams_people_and_sessions_do_not_reach_another_team() {
    let (_dir, db, team, owner) = setup();
    db.with_connection(|c| {
        let (rival, rival_owner) = second_team(c);
        let Effect::Sent { id, secret, .. } = change(c, &team, &owner, invite("ann", "member"), AT)? else { panic!() };
        // The rival owner names the first Team's invitation and person from their own workspace.
        for action in [Change::Remove { id: id.clone() }, make(&id, "guest")] {
            assert!(matches!(change(c, &rival, &rival_owner, action, AT)?, Effect::Refused(DENIED)));
        }
        // The rival owner presents their own admission against the first Team's route.
        assert!(roster(c, &team, &rival_owner, AT)?.is_none());
        assert!(matches!(change(c, &team, &rival_owner, invite("spy", "guest"), AT)?, Effect::Refused(DENIED)));
        assert!(matches!(
            change(c, &team, &rival_owner, Change::Remove { id: id.clone() }, AT)?,
            Effect::Refused(DENIED)
        ));
        // Ann joins the first Team and is made its admin.
        assert!(claim(c, invites::digest(&secret).unwrap(), "user_ann", "ann@example.test", AT)?.is_some());
        c.execute("UPDATE cloud_people SET state='active',role='admin',confirmed_until=?", [AT + 90])?;
        let ann = db::ensure_account(c, "user_ann", Some("ann@example.test"), AT)?;
        let admin = Actor { account: ann.clone(), revision: revision(c, WS, &ann, AT)?.unwrap() };
        assert!(admin.revision > 0);
        assert_eq!(manager(c, &team, &admin, AT)?, Some(false));
        assert_eq!(revision(c, OTHER, &ann, AT)?, None);
        assert!(manager(c, &rival, &admin, AT)?.is_none());
        assert!(roster(c, &rival, &admin, AT)?.is_none());
        assert!(gateway::accessible_target(c, &ann, OTHER)?.is_none());
        assert!(db::workspace_status(c, &ann, WS, AT)?.is_none(), "a joined person gets no owner's status page");
        // Her browser session and desktop token for the first Team, sent to the rival's host.
        let session = random_token();
        let digest: [u8; 32] = Sha256::digest(&session).into();
        c.execute(
            "INSERT INTO cloud_browsers(digest,workspace,account,revision,expires) VALUES(?,?,?,?,?)",
            params![digest, WS, ann, admin.revision, AT + 600],
        )?;
        let browser = Credentials::read(
            &Request::builder()
                .header(header::COOKIE, format!("__Host-krnl_session={session}"))
                .body(axum::body::Body::empty())
                .unwrap(),
        );
        assert!(browser.check(c, &team, AT)?.is_some());
        assert!(browser.check(c, &rival, AT)?.is_none());
        let api = Credentials::read(
            &Request::builder()
                .header(header::AUTHORIZATION, format!("Bearer krnls1.{}.123.sig", hex::encode(digest)))
                .body(axum::body::Body::empty())
                .unwrap(),
        );
        assert!(api.check(c, &team, AT)?.is_some());
        assert!(api.check(c, &rival, AT)?.is_none());
        c.execute(
            "INSERT INTO device_grants
            VALUES('device',zeroblob(32),?,'Desktop',zeroblob(65),'sid',?2,x'00',?3,?3,?2,NULL)",
            params![ann, AT + 600, AT],
        )?;
        let sealed = |w: &str, revision| device::Sealed {
            w: w.into(),
            g: "device".into(),
            revision,
            n: 1,
            t: String::new(),
            profile: None,
            e: AT + 600,
        };
        assert!(device::grant_actor(c, &sealed(WS, admin.revision), &team, AT)?.is_some());
        assert!(device::grant_actor(c, &sealed(WS, admin.revision), &rival, AT)?.is_none());
        assert!(device::grant_actor(c, &sealed(OTHER, admin.revision), &rival, AT)?.is_none());
        // A token sealed before this change carries revision 0, which is the owner's. It opens nothing here.
        assert!(device::grant_actor(c, &sealed(WS, 0), &team, AT)?.is_none());
        Ok(())
    })
    .unwrap();
}

#[test]
fn seats_hold_against_guest_promotion_double_claims_and_expired_links() {
    let (_dir, db, team, owner) = setup();
    db.with_connection(|c| {
        let send = |c: &mut Connection, who: &str, role: &str, at: i64| {
            let Effect::Sent { id, secret, .. } = change(c, &team, &owner, invite(who, role), at).unwrap() else {
                panic!("{who}")
            };
            (id, invites::digest(&secret).unwrap())
        };
        // Two guests join. The one paid place is still free.
        let (g1, d1) = send(c, "g1", "guest", AT);
        let (g2, d2) = send(c, "g2", "guest", AT);
        assert!(claim(c, d1, "user_g1", "g1@example.test", AT)?.is_some());
        assert!(claim(c, d2, "user_g2", "g2@example.test", AT)?.is_some());
        c.execute("UPDATE cloud_people SET state='active',confirmed_until=?", [AT + 90])?;
        assert_eq!(occupied(c, WS, AT)?, (2, 1));
        // A second promotion cannot take the seat reserved by the first.
        let raise = |c: &mut Connection, id: &str| change(c, &team, &owner, make(id, "member"), AT).unwrap();
        assert!(matches!(raise(c, &g1), Effect::Apply { .. }));
        assert!(matches!(raise(c, &g2), Effect::Refused(FULL)));
        assert!(matches!(change(c, &team, &owner, make(&g2, "admin"), AT)?, Effect::Refused(FULL)));
        assert_eq!(occupied(c, WS, AT)?, (2, 2));
        // A person still being updated cannot have their role changed again, and takes their place.
        assert!(matches!(change(c, &team, &owner, make(&g1, "guest"), AT)?, Effect::Refused(DENIED)));
        // The same account cannot hold two rows in one Team through a second address.
        let (_, d3) = send(c, "alias", "guest", AT);
        assert!(claim(c, d3, "user_g1", "alias@example.test", AT)?.is_none());
        // An invitation for an address the owner already holds is not made.
        assert!(matches!(change(c, &team, &owner, invite("owner", "guest"), AT)?, Effect::Refused(_)));
        assert!(matches!(change(c, &team, &owner, invite("G1", "guest"), AT)?, Effect::Refused(_)));
        // A link is dead at its expiry to the second, and its place is free at the same second.
        c.execute("UPDATE cloud_people SET state='removing' WHERE id=?", [&g1])?;
        let (_, d4) = send(c, "late", "member", AT);
        assert_eq!(occupied(c, WS, AT + INVITATION_SECS - 1)?, (2, 2));
        assert!(claim(c, d4, "user_late", "late@example.test", AT + INVITATION_SECS)?.is_none());
        assert_eq!(occupied(c, WS, AT + INVITATION_SECS)?, (2, 1));
        // A Team cannot be turned into a Solo plan in place: the schema refuses it.
        assert!(c.execute("UPDATE workspaces SET plan='solo',seats=1 WHERE id=?", [WS]).is_err());
        assert!(c.execute("UPDATE workspaces SET workos_org_id=NULL WHERE id=?", [WS]).is_err());
        Ok(())
    })
    .unwrap();
}

#[test]
fn a_deletion_has_one_deadline_and_only_the_same_admission_can_cancel() {
    for billing in ["paid", "comp"] {
        account_deletion(billing);
    }
}

fn account_deletion(billing: &str) {
    let (_dir, db, target, owner) = setup();
    db.with_connection(|c| {
        c.execute("UPDATE workspaces SET billing_state=?1", [billing])?;
        let Effect::Sent { id, secret, .. } = change(c, &target, &owner, invite("sam", "member"), AT)? else {
            panic!()
        };
        let email = "sam@example.test";
        claim(c, invites::digest(&secret).unwrap(), "user_sam", email, AT)?.unwrap();
        let due = AT + 7 * 86400;
        c.execute("UPDATE cloud_people SET state='active',member='sam',confirmed_until=?", [due + 1])?;
        let account = db::ensure_account(c, "user_sam", Some(email), AT)?;
        let sam = Actor { revision: revision(c, WS, &account, AT)?.unwrap(), account };
        let ask = || Change::Delete { confirm: email.into(), session: Some([7; 32]) };
        assert!(matches!(change(c, &target, &sam, ask(), AT)?, Effect::Reauth(_)));
        c.execute("UPDATE cloud_account_checks SET authenticated_at=?", [AT])?;
        assert!(matches!(change(c, &target, &sam, ask(), AT)?, Effect::Apply { .. }));
        assert!(matches!(change(c, &target, &sam, ask(), AT + 1)?, Effect::Refused(_)));
        assert!(matches!(change(c, &target, &owner, Change::Cancel {}, AT + 2)?, Effect::Refused(_)));
        assert!(matches!(change(c, &target, &sam, Change::Cancel {}, due)?, Effect::Refused(_)));
        assert!(revision(c, WS, &sam.account, due)?.is_none());
        assert!(db::workspaces(c, &sam.account, None, due)?.is_empty());
        assert_eq!(occupied(c, WS, due - 1)?, (2, 2));
        assert_eq!(occupied(c, WS, due)?, (2, 1));
        account::expire(c, &id, due)?;
        assert_eq!(occupied(c, WS, due)?, (2, 1));
        let seq = |c: &Connection| {
            c.query_row("SELECT pending_core FROM cloud_people WHERE id=?", [&id], |r| r.get::<_, i64>(0))
        };
        let first = seq(c)?;
        account::expire(c, &id, due + 1)?;
        assert_eq!(seq(c)?, first);
        Ok(())
    })
    .unwrap();
}
