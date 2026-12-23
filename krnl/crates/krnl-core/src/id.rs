//! Document ids in the format today's backend uses (hub/server/engine/ids.ts), so the React UI,
//! exports and imports cannot tell a Rust-made id from an old one: the table's number as a varint,
//! 16 bytes, and a 2-byte footer, written in base32 (32 characters for every table here).
//!
//! The 16 bytes are a UUIDv7: a millisecond timestamp and random bits. Two devices offline at the
//! same time never make the same id, and ids made on one device sort roughly by time.

const ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";

/// Declares `Table`, `Table::ALL` and `Table::name` from one list, so a table is one line.
macro_rules! tables {
    ($($variant:ident = $number:literal => $name:literal,)*) => {
        /// The tables the core stores, with the numbers today's backend gives them (registry.ts).
        /// Never renumber one: the number is part of every id made for it.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
        pub enum Table {
            $($variant = $number,)*
        }

        impl Table {
            pub const ALL: [Table; [$($number),*].len()] = [$(Table::$variant),*];

            /// The table's name in today's backend, which the UI and the live-update notices use.
            pub fn name(self) -> &'static str {
                match self {
                    $(Table::$variant => $name,)*
                }
            }
        }
    };
}

// In alphabetical order of the name, so tracks adding tables in parallel touch different lines.
tables! {
    ScheduledFunctions = 20002 => "_scheduled_functions",
    Storage = 540 => "_storage",
    // One person's About me page, and every change made to it. Both belong to the account, not to a workspace.
    AboutChanges = 40031 => "aboutChanges",
    AboutPages = 40030 => "aboutPages",
    AgentSessions = 10102 => "agentSessions",
    AgentStatus = 10001 => "agentStatus",
    // The doorbell a cloud agent gave (agent_wakes.rs): where to send a signed call when something waits for
    // it, and how the last one went. The core's own, and it stays on its device: it holds a secret.
    AgentWakes = 40013 => "agentWakes",
    // The dedupe keys `post` has seen (Phase 3A): one per workspace and key, naming the message it made,
    // so a connector's retried alert never posts twice. The core's own.
    AlertKeys = 40012 => "alertKeys",
    ApiKeys = 10018 => "apiKeys",
    AppearancePreferences = 40017 => "appearancePreferences",
    BoardComments = 10390 => "boardComments",
    BoardMedia = 10019 => "boardMedia",
    BoardOps = 10020 => "boardOps",
    Boards = 10003 => "boards",
    ChangelogEntries = 10184 => "changelogEntries",
    Channels = 10004 => "channels",
    ClientErrors = 10200 => "clientErrors",
    DatabaseChanges = 10113 => "databaseChanges",
    DatabaseComments = 10114 => "databaseComments",
    DatabaseConfirmations = 10115 => "databaseConfirmations",
    DatabaseForms = 10131 => "databaseForms",
    DatabaseImportChunks = 10251 => "databaseImportChunks",
    DatabaseImports = 10250 => "databaseImports",
    DatabaseRelationEdges = 10120 => "databaseRelationEdges",
    DatabaseRows = 10111 => "databaseRows",
    DatabaseTemplates = 10130 => "databaseTemplates",
    DatabaseViews = 10112 => "databaseViews",
    Databases = 10110 => "databases",
    Deletions = 10210 => "deletions",
    DeviceSignIns = 41000 => "deviceSignIns",
    DocEdits = 10160 => "docEdits",
    DocLinks = 10104 => "docLinks",
    DocMedia = 10109 => "docMedia",
    DocRevisions = 10103 => "docRevisions",
    // A doc's content as Yjs updates (krnl-docs `yjs`). Today's backend has no such table; the
    // numbers from 40000 are for tables only the core has, so none is ever a number the hub gives.
    DocUpdates = 40001 => "docUpdates",
    Docs = 10005 => "docs",
    ErrorDigests = 10201 => "errorDigests",
    Folders = 10100 => "folders",
    GithubDeliveries = 10183 => "githubDeliveries",
    GithubInstallations = 10180 => "githubInstallations",
    GithubLinks = 10182 => "githubLinks",
    GithubProposals = 10320 => "githubProposals",
    GithubRepos = 10181 => "githubRepos",
    GithubStrays = 10310 => "githubStrays",
    Grants = 10006 => "grants",
    Handoffs = 40016 => "handoffs",
    HistoryItems = 10030 => "historyItems",
    HistoryMessages = 10028 => "historyMessages",
    HistoryNodes = 10031 => "historyNodes",
    HistorySessions = 10029 => "historySessions",
    IssueActivity = 10007 => "issueActivity",
    // TS: hub/server/engine/registry.ts:113-114
    IssueBulkJobs = 10400 => "issueBulkJobs",
    IssueBulkPieces = 10401 => "issueBulkPieces",
    IssueDescriptions = 10171 => "issueDescriptions",
    IssueMedia = 10193 => "issueMedia",
    IssueMoves = 10270 => "issueMoves",
    IssueViews = 10194 => "issueViews",
    Issues = 10008 => "issues",
    LiveSessions = 10280 => "liveSessions",
    McpClients = 10105 => "mcpClients",
    McpCodes = 10107 => "mcpCodes",
    McpGrants = 10106 => "mcpGrants",
    McpTokens = 10108 => "mcpTokens",
    Members = 10009 => "members",
    // The files a chat message carries (attachments in chat). The core's own, so numbered from 40000.
    MessageMedia = 40014 => "messageMedia",
    Messages = 10010 => "messages",
    Notifications = 10011 => "notifications",
    Pairings = 10021 => "pairings",
    Pins = 10192 => "pins",
    Projects = 10012 => "projects",
    ReleaseFeedQueue = 10261 => "releaseFeedQueue",
    ReleaseFeeds = 10260 => "releaseFeeds",
    ReleaseSends = 10262 => "releaseSends",
    RetiredKeys = 10290 => "retiredKeys",
    Reviews = 10350 => "reviews",
    RoomCodes = 10013 => "roomCodes",
    RunIssues = 10271 => "runIssues",
    RunRefusals = 10101 => "runRefusals",
    RunRequests = 40015 => "runRequests",
    Runs = 10014 => "runs",
    SavedThemes = 40018 => "savedThemes",
    SiteConnections = 10191 => "siteConnections",
    Sites = 10190 => "sites",
    StaleDigests = 10340 => "staleDigests",
    SupportAccess = 40034 => "supportAccess",
    // The picture under a person's theme, or a workspace's: the one row that claims its stored file.
    ThemePictures = 40032 => "themePictures",
    // Knowledge App Pages and their sandboxed widgets (Intelligent UI, Phase 2). The core's own, so
    // numbered from 40000 like docUpdates.
    UiPages = 40010 => "uiPages",
    UiWidgets = 40011 => "uiWidgets",
    Users = 10016 => "users",
    WhatsTrueEvents = 10370 => "whatsTrueEvents",
    WhatsTrueLinks = 10360 => "whatsTrueLinks",
    WorkingRules = 10330 => "workingRules",
    WorkspaceAppearance = 40019 => "workspaceAppearance",
    // Themes people offered to everyone in a workspace. Each holds the theme as it was when it was offered.
    WorkspaceThemes = 40033 => "workspaceThemes",
    Workspaces = 10017 => "workspaces",
}

impl Table {
    /// Whether its rows name a workspace (`workspaceId`). Rows other rows point at in such a table
    /// (a channel, an issue) get their own live-update scope.
    pub fn in_workspace(self) -> bool {
        !matches!(
            self,
            Table::ScheduledFunctions
                | Table::AboutChanges
                | Table::AboutPages
                | Table::AppearancePreferences
                | Table::SavedThemes
                | Table::BoardMedia
                | Table::BoardOps
                | Table::DatabaseImportChunks
                | Table::DatabaseRelationEdges
                | Table::DeviceSignIns
                | Table::ErrorDigests
                | Table::GithubDeliveries
                | Table::HistoryItems
                | Table::HistoryMessages
                | Table::HistoryNodes
                | Table::HistorySessions
                | Table::IssueActivity
                | Table::IssueBulkPieces
                | Table::IssueDescriptions
                | Table::McpClients
                | Table::McpCodes
                | Table::McpTokens
                | Table::StaleDigests
                | Table::Users
                | Table::WhatsTrueEvents
                | Table::Workspaces
        )
    }

    /// Whether its rows stay on this device: never in the change log, so never sent to another
    /// device, and never taken from one. The functions this device has scheduled are its own to run:
    /// a copy on a second device would run each of them twice. Who this device signs in as is its
    /// own choice too: a row from another device must never change it. So are the dedupe keys `post`
    /// has seen: they belong to the krnl-serve a connector posts to, and the messages they made travel
    /// as messages. So is a cloud agent's doorbell: it holds a secret, sealed with this device's key, and
    /// rings from the device where it was set.
    pub fn is_local(self) -> bool {
        matches!(
            self,
            Table::ScheduledFunctions
                | Table::DatabaseImportChunks
                | Table::DatabaseImports
                | Table::AppearancePreferences
                | Table::SavedThemes
                | Table::DeviceSignIns
                | Table::AlertKeys
                | Table::SupportAccess
                | Table::AgentWakes
                | Table::RunRequests
                | Table::Handoffs
                | Table::AboutChanges
                | Table::AboutPages
                | Table::ThemePictures
                | Table::WorkspaceThemes
        )
    }

    pub fn number(self) -> u32 {
        self as u32
    }

    pub fn from_number(n: u32) -> Option<Table> {
        Table::ALL.into_iter().find(|t| t.number() == n)
    }
}

fn varint(mut n: u32, out: &mut Vec<u8>) {
    while n >= 0x80 {
        out.push((n as u8 & 0x7f) | 0x80);
        n >>= 7;
    }
    out.push(n as u8);
}

fn to_base32(bytes: &[u8]) -> String {
    let total_bits = bytes.len() * 8;
    let mut bits = (total_bits.div_ceil(5) * 5 - total_bits) as u32;
    let mut buffer: u32 = 0;
    let mut out = String::with_capacity(total_bits.div_ceil(5));
    for &b in bytes {
        buffer = (buffer << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((buffer >> bits) & 31) as usize] as char);
        }
        buffer &= (1 << bits) - 1;
    }
    out
}

fn with_footer(mut body: Vec<u8>) -> String {
    let (mut a, mut b) = (0u32, 0u32);
    for &x in &body {
        a = (a + x as u32) % 255;
        b = (b + a) % 255;
    }
    body.push(a as u8);
    body.push(b as u8);
    to_base32(&body)
}

/// A new id for a document in `table`.
pub fn new_id(table: Table) -> String {
    new_id_numbered(table.number())
}

/// A new id for a document in the table today's backend numbers `number`, one the core may not have yet.
pub fn new_id_numbered(number: u32) -> String {
    let mut body = Vec::with_capacity(20);
    varint(number, &mut body);
    body.extend_from_slice(uuid::Uuid::now_v7().as_bytes());
    with_footer(body)
}

/// The table number an id was made for, or None if it is not an id.
pub fn table_number_of(id: &str) -> Option<u32> {
    if !(31..=37).contains(&id.len()) {
        return None;
    }
    let byte_len = id.len() * 5 / 8;
    let mut bytes = Vec::with_capacity(byte_len);
    let mut buffer: u32 = 0;
    let mut bits: i32 = -((id.len() * 5 - byte_len * 8) as i32);
    for c in id.bytes() {
        let digit = ALPHABET.iter().position(|&a| a == c)? as u32;
        buffer = (buffer << 5) | digit;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            bytes.push(((buffer >> bits) & 255) as u8);
            buffer &= (1 << bits) - 1;
        }
    }
    let mut value: u32 = 0;
    for (i, b) in bytes.iter().take(5).enumerate() {
        value |= ((b & 0x7f) as u32) << (7 * i);
        if b & 0x80 == 0 {
            return (byte_len - (i + 1) == 18).then_some(value);
        }
    }
    None
}

/// Whether `id` is an id of `table`.
pub fn is_id_of(id: &str, table: Table) -> bool {
    table_number_of(id) == Some(table.number())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tables_are_listed_once_in_alphabetical_order() {
        let names: Vec<&str> = Table::ALL.iter().map(|t| t.name()).collect();
        let mut sorted = names.clone();
        sorted.sort_unstable();
        assert_eq!(names, sorted, "list tables in alphabetical order of their name");
        let numbers: std::collections::HashSet<u32> = Table::ALL.iter().map(|t| t.number()).collect();
        assert_eq!(numbers.len(), Table::ALL.len(), "two tables share a number");
    }

    #[test]
    fn ids_round_trip_their_table() {
        for t in Table::ALL {
            let id = new_id(t);
            // A table number past 16383 takes a third varint byte, so a system table's ids
            // (`_scheduled_functions`, 20002) are two letters longer, as today's engine makes them.
            assert_eq!(id.len(), if t.number() < 1 << 14 { 32 } else { 34 }, "{id}");
            assert_eq!(table_number_of(&id), Some(t.number()));
        }
    }

    #[test]
    fn reads_ids_made_by_todays_backend() {
        // Made by stableId() in hub/server/engine/ids.ts.
        assert_eq!(table_number_of("k172tw8p8avjdc2405h7safvngsfa2ya"), Some(10008));
        assert_eq!(table_number_of("m172tw8p8avjdc2405h7safvngsfa4tv"), Some(10016));
        assert_eq!(table_number_of("k975kd78avx3g9bshzr19nmngdpqyy9x"), Some(10010));
        assert_eq!(table_number_of("not an id"), None);
        assert_eq!(table_number_of(""), None);
    }

    #[test]
    fn footer_matches_todays_backend() {
        // stableId(10010, 'krnl') hashes its seed; rebuild the same body and compare the encoding.
        let id = "k975kd78avx3g9bshzr19nmngdpqyy9x";
        let mut bytes = Vec::new();
        let (mut buffer, mut bits) = (0u32, 0i32);
        for c in id.bytes() {
            buffer = (buffer << 5) | ALPHABET.iter().position(|&a| a == c).unwrap() as u32;
            bits += 5;
            if bits >= 8 {
                bits -= 8;
                bytes.push(((buffer >> bits) & 255) as u8);
                buffer &= (1 << bits) - 1;
            }
        }
        assert_eq!(with_footer(bytes[..18].to_vec()), id);
    }

    #[test]
    fn ids_made_later_sort_later() {
        let a = new_id(Table::Messages);
        std::thread::sleep(std::time::Duration::from_millis(2));
        let b = new_id(Table::Messages);
        assert!(a < b);
    }
}
