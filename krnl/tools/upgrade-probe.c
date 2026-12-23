/* Read-only snapshot of a generated fixture, using krnl-serve's bundled SQLCipher. */
#include <sqlite3.h>
#include <stdio.h>
#include <string.h>

static int rows(sqlite3 *db, const char *sql, int headers) {
    sqlite3_stmt *statement = NULL;
    int status = sqlite3_prepare_v2(db, sql, -1, &statement, NULL);
    if (status != SQLITE_OK) return status;
    if (!statement || !sqlite3_stmt_readonly(statement)) {
        sqlite3_finalize(statement);
        return SQLITE_MISUSE;
    }
    int columns = sqlite3_column_count(statement);
    if (headers) {
        fputs("C", stdout);
        for (int i = 0; i < columns; ++i) printf("\t%s", sqlite3_column_name(statement, i));
        putchar('\n');
    }
    static const char hex[] = "0123456789abcdef";
    while ((status = sqlite3_step(statement)) == SQLITE_ROW) {
        putchar('R');
        for (int i = 0; i < columns; ++i) {
            int type = sqlite3_column_type(statement, i);
            printf("\t%d", type);
            if (type == SQLITE_NULL) continue;
            const unsigned char *bytes = type == SQLITE_BLOB ? sqlite3_column_blob(statement, i)
                                                             : sqlite3_column_text(statement, i);
            int length = sqlite3_column_bytes(statement, i);
            for (int at = 0; at < length; ++at) {
                unsigned char value = bytes[at];
                putchar(hex[value >> 4]);
                putchar(hex[value & 15]);
            }
        }
        putchar('\n');
    }
    sqlite3_finalize(statement);
    return status == SQLITE_DONE ? SQLITE_OK : status;
}

static int snapshot(sqlite3 *db) {
    sqlite3_stmt *schema = NULL;
    int code = sqlite3_prepare_v2(db,
        "select name from sqlite_schema where type = 'table' order by name", -1, &schema, NULL);
    if (code != SQLITE_OK) return code;
    while ((code = sqlite3_step(schema)) == SQLITE_ROW) {
        const char *table = (const char *)sqlite3_column_text(schema, 0);
        /* Declared tables only. Search segment and cache tables are derived from documents. */
        if (!strncmp(table, "_fts_", 5) || !strncmp(table, "sqlite_stat", 11)) continue;
        char *sql = sqlite3_mprintf("select * from \"%w\"", table);
        if (!sql) {
            code = SQLITE_NOMEM;
            break;
        }
        printf("T\t%s\n", table);
        code = rows(db, sql, 1);
        sqlite3_free(sql);
        if (code != SQLITE_OK) break;
    }
    sqlite3_finalize(schema);
    return code == SQLITE_DONE ? SQLITE_OK : code;
}

int main(int argc, char **argv) {
    char key[65] = {0};
    char pragma[100];
    if ((argc != 2 && argc != 3) || fread(key, 1, 64, stdin) != 64 ||
        strspn(key, "0123456789abcdef") != 64) {
        fputs("usage: upgrade-probe DB [read-only SELECT] < hex-key\n", stderr);
        return 2;
    }
    snprintf(pragma, sizeof(pragma), "pragma key = \"x'%s'\"", key);
    sqlite3 *db = NULL;
    int code = sqlite3_open_v2(argv[1], &db, SQLITE_OPEN_READONLY, NULL);
    if (code == SQLITE_OK) {
        sqlite3_busy_timeout(db, 1500);
        code = sqlite3_exec(db, pragma, NULL, NULL, NULL);
    }
    if (code == SQLITE_OK) {
        code = argc == 3 ? rows(db, argv[2], 0) : snapshot(db);
    }
    sqlite3_close(db);
    if (code != SQLITE_OK) {
        fprintf(stderr, "upgrade probe SQLite code %d\n", code);
        return 1;
    }
    return 0;
}
