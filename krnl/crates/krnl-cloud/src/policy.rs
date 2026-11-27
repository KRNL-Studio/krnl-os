//! Launch terms shared by the dashboard and later billing and provisioning steps.

pub const SOLO_MONTHLY_USD_CENTS: u32 = 1_900;
pub const TEAM_MONTHLY_USD_CENTS_PER_SEAT: u32 = 2_500;
pub const BILLING_CADENCE: &str = "monthly";
pub const SOLO_SEATS: u32 = 1;
pub const TEAM_MINIMUM_SEATS: u32 = 2;
pub const OWNER_COUNTS_AS_SEAT: bool = true;
pub const AGENTS_COUNT_AS_SEATS: bool = false;
pub const READ_ONLY_GUESTS_COUNT_AS_SEATS: bool = false;
pub const TRIAL_DAYS: u32 = 14;
pub const TRIAL_REQUIRES_CARD: bool = true;
pub const TRIALS_PER_PERSON: u32 = 1;
pub const TRIALS_PER_TEAM: u32 = 1;
pub const FAILED_PAYMENT_READ_ONLY_AFTER_DAYS: u32 = 7;
pub const SUSPENDED_DATA_RETENTION_DAYS: u32 = 30;
pub const LAUNCH_REGION: &str = "sin";
