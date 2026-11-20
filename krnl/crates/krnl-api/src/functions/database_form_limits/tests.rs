use super::*;
use krnl_store::Store;
use std::path::PathBuf;

const NOW: f64 = 1_900_000_000_000.0;
const KEY: [u8; 32] = [61; 32];
const BUCKET_KEY: &str = "owned-fixture-key";

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("krnl-form-limits-{}-{}", std::process::id(), rand::random::<u64>()));
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }
    fn db(&self) -> PathBuf {
        self.0.join("profile.db")
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

fn snapshot(r: &Read) -> Vec<(String, String, f64, f64)> {
    r.conn()
        .prepare("select name,key,value,ts from databaseFormLimits order by name,key")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))
        .unwrap()
        .collect::<krnl_store::rusqlite::Result<_>>()
        .unwrap()
}

// TS: databaseFormLimits.ts:7 formLimiter, whose buckets are rows of the limiter component's table. They live in
// the profile's file here, so closing the profile and opening it again keeps every balance and timestamp.
#[test]
fn balances_and_timestamps_survive_closing_and_reopening_the_profile() {
    let scratch = Scratch::new();
    let expected = {
        let store = Store::open(&scratch.db(), &KEY).unwrap();
        let (_, writes) = store
            .write_tracked(|w| {
                for (l, count) in [(&FORM_IP, 10.0), (&FORM_TOTAL, 100.0), (&FORM_DAILY, 500.0), (&FORM_TRAPPED, 120.0)]
                {
                    assert!(limit(w, l, BUCKET_KEY, count, NOW)?.is_ok());
                    assert_eq!(held(w, l, BUCKET_KEY)?.unwrap().value, l.capacity - count);
                }
                Ok(())
            })
            .unwrap();
        assert!(writes.is_empty(), "private buckets announced domain writes");
        store.read(|r| Ok(snapshot(r))).unwrap()
    };
    let store = Store::open(&scratch.db(), &KEY).unwrap();
    store
        .read(|r| {
            assert_eq!(snapshot(r), expected, "reopening changed a balance or its timestamp");
            assert!(!check(r, &FORM_IP, BUCKET_KEY, 1.0, NOW)?);
            assert!(!check(r, &FORM_TOTAL, BUCKET_KEY, 1.0, NOW)?);
            assert!(!room_today(r, BUCKET_KEY, 500.0, NOW)?);
            assert_eq!(held(r, &FORM_TRAPPED, BUCKET_KEY)?.unwrap().value, 999_880.0);
            assert_eq!(r.conn().query_row("select count(*) from ops", [], |row| row.get::<_, i64>(0))?, 0);
            Ok(())
        })
        .unwrap();
}

// TS: @convex-dev/rate-limiter component/lib.js checkRateLimit and internal.js returnSingle/validateRequest.
#[test]
fn checks_and_refused_takes_leave_stored_state_unchanged() {
    let scratch = Scratch::new();
    let store = Store::open(&scratch.db(), &KEY).unwrap();
    store
        .read(|r| {
            let changes = r.conn().total_changes();
            for _ in 0..2 {
                assert!(check(r, &FORM_IP, BUCKET_KEY, 10.0, NOW)?);
                assert!(room_today(r, BUCKET_KEY, 500.0, NOW)?);
            }
            assert!(snapshot(r).is_empty(), "check created a bucket or fixed-window phase");
            assert_eq!(r.conn().total_changes(), changes);
            Ok(())
        })
        .unwrap();
    store
        .write(|w| {
            assert!(limit(w, &FORM_IP, BUCKET_KEY, 10.0, NOW)?.is_ok());
            let before = snapshot(w);
            let changes = w.conn().total_changes();
            assert!(!check(w, &FORM_IP, BUCKET_KEY, 1.0, NOW + 1.0)?);
            assert!(limit(w, &FORM_IP, BUCKET_KEY, 1.0, NOW + 1.0)?.is_err());
            assert_eq!(snapshot(w), before, "refusal stored a partial refill or newer timestamp");
            assert_eq!(w.conn().total_changes(), changes);
            let message = "Rate limit formIP count 11 exceeds 10.";
            assert_eq!(limit(w, &FORM_IP, "absent", 11.0, NOW).unwrap_err().to_string(), message);
            assert_eq!(check(w, &FORM_IP, "absent", 11.0, NOW).unwrap_err().to_string(), message);
            assert!(held(w, &FORM_IP, "absent")?.is_none());
            assert_eq!(w.conn().total_changes(), changes);
            Ok(())
        })
        .unwrap();
}

// TS: @convex-dev/rate-limiter shared.js calculateRateLimit; boundary vectors read from the installed source.
#[test]
fn persisted_token_refill_and_fixed_window_boundaries_match_the_source() {
    let scratch = Scratch::new();
    let store = Store::open(&scratch.db(), &KEY).unwrap();
    store
        .write(|w| {
            assert!(limit(w, &FORM_IP, BUCKET_KEY, 10.0, NOW)?.is_ok());
            assert!(!check(w, &FORM_IP, BUCKET_KEY, 1.0, NOW + 5_999.0)?);
            assert!(check(w, &FORM_IP, BUCKET_KEY, 1.0, NOW + 6_000.0)?);
            assert_eq!(held(w, &FORM_IP, BUCKET_KEY)?, Some(Held { value: 0.0, ts: NOW }));
            assert!(limit(w, &FORM_IP, BUCKET_KEY, 1.0, NOW + 6_000.0)?.is_ok());
            assert!(limit(w, &FORM_IP, BUCKET_KEY, 1.0, NOW)?.is_err()); // Backwards clock, as the source calculates it.
            assert_eq!(held(w, &FORM_IP, BUCKET_KEY)?, Some(Held { value: 0.0, ts: NOW + 6_000.0 }));
            assert!(limit(w, &FORM_IP, BUCKET_KEY, 10.0, NOW + 606_000.0)?.is_ok()); // Refill caps at capacity.
            assert!(limit(w, &FORM_DAILY, BUCKET_KEY, FORM_DAILY_MAX, NOW)?.is_ok());
            let fixed = held(w, &FORM_DAILY, BUCKET_KEY)?.unwrap();
            assert_eq!(fixed.value, 0.0);
            assert!(fixed.ts <= NOW && fixed.ts > NOW - DAY);
            let next = fixed.ts + DAY;
            assert!(limit(w, &FORM_DAILY, BUCKET_KEY, 1.0, next - 1.0)?.is_err());
            assert!(check(w, &FORM_DAILY, BUCKET_KEY, 1.0, next)?);
            assert_eq!(held(w, &FORM_DAILY, BUCKET_KEY)?, Some(fixed));
            assert!(limit(w, &FORM_DAILY, BUCKET_KEY, 1.0, next)?.is_ok());
            assert_eq!(held(w, &FORM_DAILY, BUCKET_KEY)?, Some(Held { value: 9_999.0, ts: next }));
            assert!(limit(w, &FORM_DAILY, BUCKET_KEY, FORM_DAILY_MAX, next + 3.0 * DAY)?.is_ok());
            assert_eq!(held(w, &FORM_DAILY, BUCKET_KEY)?, Some(Held { value: 0.0, ts: next + 3.0 * DAY }));
            Ok(())
        })
        .unwrap();
}

// TS: @convex-dev/rate-limiter shared.js:119-132, calculateRateLimit's retryAfter; the vectors are what the
// installed source computes for the same buckets.
#[test]
fn a_refused_take_says_when_it_would_fit_as_the_source_computes_it() {
    let scratch = Scratch::new();
    let store = Store::open(&scratch.db(), &KEY).unwrap();
    store
        .write(|w| {
            assert!(limit(w, &FORM_IP, BUCKET_KEY, 10.0, NOW)?.is_ok());
            assert_eq!(limit(w, &FORM_IP, BUCKET_KEY, 1.0, NOW + 1.0)?, Err(5999.0));
            let window = Limit { name: "fixture", kind: Kind::FixedWindow, rate: 3.0, period: DAY, capacity: 10.0 };
            w.conn().execute(
                "insert into databaseFormLimits (name, key, value, ts) values ('formDaily', ?1, 0, ?2), ('fixture', ?1, 5, ?2)",
                params![BUCKET_KEY, NOW - 1000.0],
            )?;
            assert_eq!(limit(w, &FORM_DAILY, BUCKET_KEY, 1.0, NOW)?, Err(86_399_000.0));
            assert_eq!(limit(w, &FORM_DAILY, BUCKET_KEY, 1.0, NOW + DAY - 1001.0)?, Err(1.0));
            assert_eq!(limit(w, &window, BUCKET_KEY, 10.0, NOW)?, Err(172_799_000.0));
            Ok(())
        })
        .unwrap();
}

// TS: databaseFormLimits.ts roomToday: changing the owner's limit never resets the used count or phase.
#[test]
fn owner_limit_changes_and_profile_key_and_family_independence() {
    let first = Scratch::new();
    let second = Scratch::new();
    let a = Store::open(&first.db(), &KEY).unwrap();
    let b = Store::open(&second.db(), &KEY).unwrap();
    a.write(|w| {
        assert!(limit(w, &FORM_DAILY, BUCKET_KEY, 3.0, NOW)?.is_ok());
        let before = held(w, &FORM_DAILY, BUCKET_KEY)?;
        for (allowed, expected) in [(3.0, false), (4.0, true), (2.0, false), (500.0, true)] {
            assert_eq!(room_today(w, BUCKET_KEY, allowed, NOW)?, expected);
        }
        assert_eq!(held(w, &FORM_DAILY, BUCKET_KEY)?, before);
        assert!(limit(w, &FORM_IP, BUCKET_KEY, 10.0, NOW)?.is_ok());
        assert!(check(w, &FORM_TOTAL, BUCKET_KEY, 100.0, NOW)?);
        assert!(check(w, &FORM_IP, "another-key", 10.0, NOW)?);
        Ok(())
    })
    .unwrap();
    b.read(|r| {
        assert!(room_today(r, BUCKET_KEY, 3.0, NOW)?);
        assert!(check(r, &FORM_IP, BUCKET_KEY, 10.0, NOW)?);
        assert!(snapshot(r).is_empty());
        Ok(())
    })
    .unwrap();
    a.read(|r| {
        assert!(!check(r, &FORM_IP, BUCKET_KEY, 1.0, NOW)?);
        assert!(!room_today(r, BUCKET_KEY, 3.0, NOW)?);
        Ok(())
    })
    .unwrap();
}

// TS: databaseFormLimits.ts:7 formLimiter. Its buckets are written in the calling mutation's transaction, so a
// call that fails leaves an existing bucket as it was and makes no new one.
#[test]
fn rollback_restores_existing_bucket_time_and_discards_new_buckets() {
    let scratch = Scratch::new();
    let store = Store::open(&scratch.db(), &KEY).unwrap();
    store
        .write(|w| {
            assert!(limit(w, &FORM_IP, BUCKET_KEY, 10.0, NOW)?.is_ok());
            Ok(())
        })
        .unwrap();
    let before = store.read(|r| Ok(snapshot(r))).unwrap();
    let result: anyhow::Result<()> = store.write(|w| {
        assert!(limit(w, &FORM_IP, BUCKET_KEY, 1.0, NOW + 6_000.0)?.is_ok());
        assert_eq!(held(w, &FORM_IP, BUCKET_KEY)?.unwrap().ts, NOW + 6_000.0);
        assert!(limit(w, &FORM_TRAPPED, BUCKET_KEY, 120.0, NOW)?.is_ok());
        assert_ne!(snapshot(w), before);
        anyhow::bail!("owned fixture rollback")
    });
    assert_eq!(result.unwrap_err().to_string(), "owned fixture rollback");
    assert_eq!(store.read(|r| Ok(snapshot(r))).unwrap(), before);
}

// TS: hub/convex/publicLimits.test.ts:8,41. The two page families and submission budgets stay separate.
#[test]
fn devmode_frame_and_form_pages_have_independent_address_buckets() {
    let scratch = Scratch::new();
    let store = Store::open(&scratch.db(), &KEY).unwrap();
    let (_, writes) = store
        .write_tracked(|w| {
            for _ in 0..60 {
                assert_eq!(limit(w, &DEVMODE_FRAME, BUCKET_KEY, 1.0, NOW)?, Ok(()));
            }
            assert_eq!(limit(w, &DEVMODE_FRAME, BUCKET_KEY, 1.0, NOW)?, Err(1000.0));
            assert_eq!(limit(w, &FORM_PAGE, BUCKET_KEY, 1.0, NOW)?, Ok(()));
            assert!(check(w, &FORM_IP, BUCKET_KEY, 10.0, NOW)?);
            assert_eq!(limit(w, &DEVMODE_FRAME, "other-address", 1.0, NOW)?, Ok(()));
            assert_eq!(held(w, &DEVMODE_FRAME, BUCKET_KEY)?, Some(Held { value: 0.0, ts: NOW }));
            assert_eq!(held(w, &FORM_PAGE, BUCKET_KEY)?, Some(Held { value: 59.0, ts: NOW }));
            Ok(())
        })
        .unwrap();
    assert!(writes.is_empty());
}
