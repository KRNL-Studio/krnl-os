/* Read only fixture diagnostics with the same SQLCipher build as krnl-serve. */
#include <sqlite3.h>
#include <stdio.h>
#include <string.h>

static const char *app_query =
    "select coalesce((select max(seq) from sync_outbox_v2), 0), "
    "(select count(*) from sync_dirty_v2), "
    "(select count(*) from _scheduled_functions "
    "where doc ->> '$.state.kind' = 'inProgress' or "
    "(doc ->> '$.state.kind' = 'pending' and doc ->> '$.scheduledTime' <= "
    "(julianday('now') - 2440587.5) * 86400000.0)), "
    "(select count(*) from sync_receipts_v2)";

/* The v2 journal stores IDs, separately from legacy ops. Inspect the materialized
 * rows that have admitted batch provenance and return counts only. */
static const char *secrets_query =
    "with admitted as (select distinct j.tbl, j.id from sync_batch_ops_v2 b "
    "join sync_journal_v2 j on b.op_id = j.op_id) "
    "select (select count(*) from databaseForms d join admitted a on a.tbl = 10131 and a.id = d.id), "
    "(select count(*) from databaseForms d join admitted a on a.tbl = 10131 and a.id = d.id "
    "where json_type(d.doc, '$.token') is not null or json_type(d.doc, '$.tokenHash') is not null) + "
    "(select count(*) from users u join admitted a on a.tbl = 10016 and a.id = u.id "
    "where json_type(u.doc, '$.tokenIdentifier') is not null or json_type(u.doc, '$.previousTokenIdentifier') is not null) + "
    "(select count(*) from whatsTrueLinks w join admitted a on a.tbl = 10360 and a.id = w.id "
    "where json_type(w.doc, '$.credential') is not null or json_type(w.doc, '$.tokenId') is not null), "
    "(select count(*) from databaseFormPublications)";

static const char *message_query =
    "select count(*) from messages m where m.id = ?1 and json_type(m.doc, '$.body') = 'text' "
    "and exists (select 1 from sync_batch_ops_v2 b join sync_journal_v2 j on b.op_id = j.op_id "
    "where j.tbl = 10010 and j.id = m.id)";

static const char *sync_query =
    "select 0, position, 0, '', '' from v2_outbound_cursor "
    "union all select 1, bytes, 0, '', '' from v2_stage_total "
    "union all select 2, seq, coalesce(fork, 0), hex(route), hex(hash) "
    "from v2_streams where seq > 0 or fork is not null "
    "order by 1, 4";

static const char *scale_app_query =
    "select (select count(*) from issues), "
    "(select count(*) from issueActivity where doc ->> '$.kind' = 'comment'), "
    "(select count(*) from docs), (select count(*) from docRevisions), "
    "(select count(*) from databaseRows), "
    "(select count(*) from issues where doc ->> '$.title' like 'Week edit %'), "
    "(select count(*) from _storage s where exists "
    "(select 1 from fileChunks c where c.id = s.doc ->> '$.path')), "
    "(select coalesce(sum(length(bytes)),0) from _storage s cross join fileChunks c on c.id = s.doc ->> '$.path'), "
    "(select coalesce(sum(length(content)),0) from fileUploadChunks), "
    "(select freelist_count from pragma_freelist_count)";

static const char *scale_outbox_query =
    "select (select count(*) from sync_outbox_v2), "
    "(select coalesce(sum(length(mutation)),0) from sync_outbox_rows_v2), "
    "(select count(*) from sync_receipts_v2)";

static const char *scale_sync_query =
    "select (select count(*) from entries), "
    "(select position from v2_outbound_cursor), "
    "(select bytes from v2_stage_total), (select freelist_count from pragma_freelist_count)";

static const char *bound_query(const char *mode) {
    if (!strcmp(mode, "message")) return message_query;
    if (!strcmp(mode, "scope-key")) return "select count(*) from kv where k = ?1";
    if (!strcmp(mode, "folders")) return "select count(*) from folders where id = ?1";
    if (!strcmp(mode, "issues")) return "select count(*) from issues where id = ?1";
    if (!strcmp(mode, "docs")) return "select count(*) from docs where id = ?1";
    return NULL;
}

int main(int argc, char **argv) {
    char key[65] = {0};
    char pragma[100];
    sqlite3 *db = NULL;
    sqlite3_stmt *statement = NULL;
    int result = SQLITE_ERROR;
    const char *query = argc == 4 ? bound_query(argv[1]) : NULL;

    if (!query && (argc != 3 || (strcmp(argv[1], "app") && strcmp(argv[1], "sync") && strcmp(argv[1], "secrets") &&
            strcmp(argv[1], "scale-app") && strcmp(argv[1], "scale-sync") && strcmp(argv[1], "scale-blobs") &&
            strcmp(argv[1], "scale-outbox") && strcmp(argv[1], "scale-plan")))) {
        fputs("usage: profile-probe [app|sync|secrets] PATH < hex-key or "
              "profile-probe [message|scope-key|folders|issues|docs] PATH ID < hex-key\n", stderr);
        return 2;
    }
    if (fread(key, 1, 64, stdin) != 64 || strspn(key, "0123456789abcdef") != 64) {
        fputs("missing or malformed fixture key\n", stderr);
        return 2;
    }
    if (!query) {
        query = sync_query;
        if (!strcmp(argv[1], "app")) query = app_query;
        if (!strcmp(argv[1], "secrets")) query = secrets_query;
        if (!strcmp(argv[1], "scale-app")) query = scale_app_query;
        if (!strcmp(argv[1], "scale-sync")) query = scale_sync_query;
        if (!strcmp(argv[1], "scale-outbox")) query = scale_outbox_query;
        if (!strcmp(argv[1], "scale-plan")) query =
            "select coalesce(sum(length(plan)),0) from sync_outbox_plan_v2";
        if (!strcmp(argv[1], "scale-blobs")) query =
            "select coalesce(sum(length(bytes)),0) from sync_blob_parts_v2";
    }
    snprintf(pragma, sizeof(pragma), "pragma key = \"x'%s'\"", key);
    result = sqlite3_open_v2(argv[2], &db, SQLITE_OPEN_READONLY, NULL);
    if (result != SQLITE_OK) goto done;
    sqlite3_busy_timeout(db, 500);
    result = sqlite3_exec(db, pragma, NULL, NULL, NULL);
    if (result != SQLITE_OK) goto done;
    result = sqlite3_prepare_v2(db, query, -1, &statement, NULL);
    if (result == SQLITE_ERROR) {
        const char *missing = sqlite3_errmsg(db);
        if ((!strcmp(argv[1], "scale-blobs") && !strcmp(missing, "no such table: sync_blob_parts_v2")) ||
            (!strcmp(argv[1], "scale-plan") && !strcmp(missing, "no such table: sync_outbox_plan_v2"))) {
            puts("0");
            result = SQLITE_DONE;
            goto done;
        }
        if (!strcmp(argv[1], "scale-outbox") && !strcmp(missing, "no such table: sync_outbox_v2")) {
            puts("0\t0\t0");
            result = SQLITE_DONE;
            goto done;
        }
        fprintf(stderr, "preparing profile probe: %s\n", missing);
    }
    if (result != SQLITE_OK) goto done;
    if (argc == 4) {
        result = sqlite3_bind_text(statement, 1, argv[3], -1, SQLITE_STATIC);
        if (result != SQLITE_OK) goto done;
    }
    while ((result = sqlite3_step(statement)) == SQLITE_ROW) {
        const char *separator = "";
        for (int column = 0; column < sqlite3_column_count(statement); column++) {
            printf("%s%s", separator, sqlite3_column_text(statement, column));
            separator = "\t";
        }
        putchar('\n');
    }
done:
    sqlite3_finalize(statement);
    sqlite3_close(db);
    if (result != SQLITE_DONE) {
        fprintf(stderr, "profile probe failed with SQLite code %d\n", result);
        return 1;
    }
    return 0;
}
