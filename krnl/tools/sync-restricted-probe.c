/* Read-only counts for generated fixtures. The device or database key comes from stdin. */
#include <sqlite3.h>
#include <stdio.h>
#include <string.h>

static const char *query_for(const char *mode) {
    if (!strcmp(mode, "scope-key")) return "select count(*) from kv where k = ?1";
    if (!strcmp(mode, "folders")) return "select count(*) from folders where id = ?1";
    if (!strcmp(mode, "issues")) return "select count(*) from issues where id = ?1";
    if (!strcmp(mode, "docs")) return "select count(*) from docs where id = ?1";
    return NULL;
}

int main(int argc, char **argv) {
    const char *query = argc == 4 ? query_for(argv[1]) : NULL;
    if (!query) {
        fputs("usage: sync-restricted-probe MODE DB ID < fixture-key\n", stderr);
        return 2;
    }
    char key[65] = {0};
    if (fread(key, 1, 64, stdin) != 64 || strspn(key, "0123456789abcdef") != 64) {
        fputs("missing or malformed fixture key\n", stderr);
        return 2;
    }
    char pragma[100];
    snprintf(pragma, sizeof(pragma), "pragma key = \"x'%s'\"", key);
    sqlite3 *db = NULL;
    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_open_v2(argv[2], &db, SQLITE_OPEN_READONLY, NULL);
    if (rc == SQLITE_OK) rc = sqlite3_busy_timeout(db, 1000);
    if (rc == SQLITE_OK) rc = sqlite3_exec(db, pragma, NULL, NULL, NULL);
    if (rc == SQLITE_OK) rc = sqlite3_prepare_v2(db, query, -1, &stmt, NULL);
    if (rc == SQLITE_OK) rc = sqlite3_bind_text(stmt, 1, argv[3], -1, SQLITE_STATIC);
    if (rc == SQLITE_OK) rc = sqlite3_step(stmt);
    if (rc == SQLITE_ROW) printf("%d\n", sqlite3_column_int(stmt, 0));
    sqlite3_finalize(stmt);
    sqlite3_close(db);
    if (rc == SQLITE_ROW) return 0;
    fprintf(stderr, "restricted fixture probe failed with SQLite code %d\n", rc);
    return 1;
}
