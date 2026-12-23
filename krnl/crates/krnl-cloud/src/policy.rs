//! Launch terms shared by the dashboard and later billing and provisioning steps.

pub const SOLO_MONTHLY_USD_CENTS: u32 = 1_900;
pub const TEAM_MONTHLY_USD_CENTS_PER_SEAT: u32 = 2_500;
pub const BILLING_CADENCE: &str = "monthly";
pub const SOLO_SEATS: u32 = 1;
pub const TEAM_MINIMUM_SEATS: u32 = 2;
pub const OWNER_COUNTS_AS_SEAT: bool = true;
pub const AGENTS_COUNT_AS_SEATS: bool = false;
pub const GUESTS_COUNT_AS_SEATS: bool = false;
pub const SOLO_GUESTS: i64 = 5;
pub const TEAM_GUESTS: i64 = 50;
pub const TRIAL_DAYS: u32 = 14;
/// Seats a Team workspace can use during a trial with no card.
pub const TRIAL_TEAM_SEATS: u32 = 3;
/// How many trials with no card may be open at once. This is what holds the hosting bill: three places in
/// use all month cost about 19 US dollars (docs/cloud.md, Launch terms).
pub const TRIALS_OPEN_AT_ONCE: u32 = 3;
/// How many may start in one UTC day, so that a single burst cannot take every place.
pub const TRIALS_PER_DAY: u32 = 2;
/// How long the Personal space of a Team seat stays open after the seat ends, while its person decides.
pub const SEAT_SPACE_STAYS_DAYS: u32 = 30;
pub const FAILED_PAYMENT_READ_ONLY_AFTER_DAYS: u32 = 7;
pub const SUSPENDED_DATA_RETENTION_DAYS: u32 = 30;
pub const LAUNCH_REGION: &str = "sin";

pub const TEAM_INVITES_PER_MINUTE: i64 = 20;
pub const TEAM_INVITES_PER_DAY: i64 = 100;
pub const TEAM_PENDING_INVITES: i64 = 50;
pub const TEAM_INVITE_COOLDOWN_SECS: i64 = 15 * 60;
