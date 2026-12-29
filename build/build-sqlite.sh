#!/bin/sh
# Mirror Alpine main/sqlite 3.55.0-r0 to preserve its exported ABI and features.
set -eu
export LC_ALL=C
tar -xzf sqlite.tgz
cd sqlite-autoconf-3550000
python3 -IB ../apply-sqlite.py
export CFLAGS="-O2 -fstack-protector-strong -D_FORTIFY_SOURCE=2 \
-DSQLITE_ENABLE_FTS3_PARENTHESIS -DSQLITE_ENABLE_COLUMN_METADATA \
-DSQLITE_SECURE_DELETE -DSQLITE_ENABLE_UNLOCK_NOTIFY -DSQLITE_ENABLE_RTREE \
-DSQLITE_ENABLE_GEOPOLY -DSQLITE_USE_URI -DSQLITE_ENABLE_DBSTAT_VTAB \
-DSQLITE_SOUNDEX -DSQLITE_MAX_VARIABLE_NUMBER=250000"
export LDFLAGS="-Wl,-z,relro,-z,now -Wl,--as-needed"
./configure --prefix=/usr --enable-threadsafe --enable-readline \
    --with-readline-header=/usr/include/readline/readline.h \
    --enable-session --enable-static --enable-fts3 --enable-fts4 --enable-fts5 --soname=legacy
make libsqlite3.so
mkdir -p /out
lib=libsqlite3.so.3.55.0
sha256sum "/usr/lib/$lib" > /out/alpine.sha256
install -m 755 libsqlite3.so "/out/$lib"
strip --strip-unneeded "/out/$lib"
ln -s "$lib" /out/libsqlite3.so.0
for dir in /usr/lib /out; do
    readelf -d "$dir/$lib" | grep -F '(SONAME)' | grep -F '[libsqlite3.so.0]'
    nm -D --defined-only "$dir/$lib" | awk '{print $2,$3}' | sort > "$dir.abi"
    LD_LIBRARY_PATH="$dir" python3 -IB - <<'PY' > "$dir.options"
import sqlite3
from pathlib import Path
assert sqlite3.sqlite_version == "3.55.0"
db = sqlite3.connect(":memory:")
for row in sorted(db.execute("PRAGMA compile_options")):
    print(row[0])
db.execute("CREATE VIRTUAL TABLE terms USING fts5(value, prefix='2 3')")
db.execute("INSERT INTO terms VALUES ('service ready')")
assert db.execute("SELECT highlight(terms, 0, '[', ']') FROM terms WHERE terms MATCH 'serv*'").fetchall() == [("[service] ready",)]
if "/out/libsqlite3.so.3.55.0" in Path("/proc/self/maps").read_text():
    try:
        db.execute("CREATE VIRTUAL TABLE invalid_docs USING fts5(x, content_rowid='key')")
    except sqlite3.OperationalError as exc:
        assert "requires an external content table" in str(exc), str(exc)
    else:
        raise AssertionError("FTS5 silently accepted an invalid content_rowid")
    db.execute("CREATE VIRTUAL TABLE wordlist USING fts5vocab(terms, 'row')")
    assert db.execute("SELECT term FROM wordlist ORDER BY term").fetchall() == [("ready",), ("service",)]
db.commit()
db.execute("VACUUM")
assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
PY
done
diff -u /usr/lib.abi /out.abi
diff -u /usr/lib.options /out.options
echo "SQLite ABI, compile options, FTS5 and integrity checks passed"
