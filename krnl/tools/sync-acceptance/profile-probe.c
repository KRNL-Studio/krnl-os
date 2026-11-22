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

static const char *sync_query =
    "select 0, position, 0, '', '' from v2_outbound_cursor "
    "union all select 1, bytes, 0, '', '' from v2_stage_total "
    "union all select 2, seq, coalesce(fork, 0), hex(route), hex(hash) "
    "from v2_streams where seq > 0 or fork is not null "
    "order by 1, 4";

int main(int argc, char **argv) {
    char key[65] = {0};
    char pragma[100];
    sqlite3 *db = NULL;
    sqlite3_stmt *statement = NULL;
    int result = SQLITE_ERROR;
    int app;

    if (argc != 3 || (strcmp(argv[1], "app") && strcmp(argv[1], "sync"))) {
        fputs("usage: profile-probe [app|sync] PATH < hex-key\n", stderr);
        return 2;
    }
    if (fread(key, 1, 64, stdin) != 64 || strspn(key, "0123456789abcdef") != 64) {
        fputs("missing or malformed fixture key\n", stderr);
        return 2;
    }
    app = !strcmp(argv[1], "app");
    snprintf(pragma, sizeof(pragma), "pragma key = \"x'%s'\"", key);
    result = sqlite3_open_v2(argv[2], &db, SQLITE_OPEN_READONLY, NULL);
    if (result != SQLITE_OK) goto done;
    sqlite3_busy_timeout(db, 500);
    result = sqlite3_exec(db, pragma, NULL, NULL, NULL);
    if (result != SQLITE_OK) goto done;
    result = sqlite3_prepare_v2(db, app ? app_query : sync_query, -1, &statement, NULL);
    if (result != SQLITE_OK) goto done;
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
