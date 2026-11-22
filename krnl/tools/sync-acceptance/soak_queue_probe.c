/* Supplemental read-only counts for the fixture inbox. Build with the bundled SQLCipher. */
#include <sqlite3.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
    char key[65] = {0};
    char pragma[100];
    if (argc != 2 || fread(key, 1, 64, stdin) != 64 ||
        strspn(key, "0123456789abcdef") != 64) {
        fputs("usage: soak-queue-probe SYNC_DB < hex-key\n", stderr);
        return 2;
    }

    snprintf(pragma, sizeof(pragma), "pragma key = \"x'%s'\"", key);
    sqlite3 *db = NULL;
    sqlite3_stmt *statement = NULL;
    int code = sqlite3_open_v2(argv[1], &db, SQLITE_OPEN_READONLY, NULL);
    if (code == SQLITE_OK) {
        sqlite3_busy_timeout(db, 500);
        code = sqlite3_exec(db, pragma, NULL, NULL, NULL);
    }
    if (code == SQLITE_OK) {
        code = sqlite3_prepare_v2(db,
            "select (select count(*) from (select 1 from v2_stage group by peer, hash)), "
            "(select count(*) from v2_batch_pending), "
            "(select coalesce(sum(bytes), 0) from v2_batch_pending)", -1, &statement, NULL);
    }
    if (code == SQLITE_OK) {
        code = sqlite3_step(statement);
        if (code == SQLITE_ROW) {
            printf("%lld\t%lld\t%lld\n", sqlite3_column_int64(statement, 0),
                sqlite3_column_int64(statement, 1), sqlite3_column_int64(statement, 2));
            code = SQLITE_OK;
        }
    }
    sqlite3_finalize(statement);
    sqlite3_close(db);
    if (code != SQLITE_OK) {
        fprintf(stderr, "inbox probe SQLite code %d\n", code);
        return 1;
    }
    return 0;
}
