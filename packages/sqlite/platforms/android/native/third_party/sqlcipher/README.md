# SQLCipher Amalgamation

Place `sqlite3.c` and `sqlite3.h` generated from the SQLCipher source in this directory before building with `fishqlite.sqliteImpl=sqlcipher`.

## Generating the amalgamation

You need a Linux/macOS shell with `gcc`, `make`, and `tcl` installed.  On Windows, use WSL.

```bash
# 1. Install build tools (WSL Ubuntu — run once)
sudo apt-get install -y gcc make tcl

# 2. Enter the SQLCipher source directory
cd /mnt/sqlcipher-4.16.0

# 3. Configure with the codec flag enabled
./configure CFLAGS="-DSQLITE_HAS_CODEC"

# 4. Generate the amalgamation files
make sqlite3.c sqlite3.h
```

The generated `sqlite3.c` and `sqlite3.h` will appear in the root of the source tree.

## Copying into the package

```bash
# Copy from the SQLCipher source to this directory
cp sqlite3.c /mnt/d/Code/NativeScript/fishqlite/packages/sqlite/platforms/android/native/third_party/sqlcipher/
cp sqlite3.h /mnt/d/Code/NativeScript/fishqlite/packages/sqlite/platforms/android/native/third_party/sqlcipher/

# Also mirror to dist/
cp sqlite3.c /mnt/d/Code/NativeScript/fishqlite/dist/packages/sqlite/platforms/android/native/third_party/sqlcipher/
cp sqlite3.h /mnt/d/Code/NativeScript/fishqlite/dist/packages/sqlite/platforms/android/native/third_party/sqlcipher/
```

## Building with SQLCipher

Set the Gradle property in `gradle.properties` of the consuming app:

```properties
fishqlite.sqliteImpl=sqlcipher
```

Or pass it on the CLI:

```bash
ns run android -- --env.gradleArgs="-Pfishqlite.sqliteImpl=sqlcipher"
```

## Crypto backend

The CMakeLists.txt in this directory compiles the amalgamation with:

| Define                       | Value                                                 |
| ---------------------------- | ----------------------------------------------------- |
| `SQLITE_HAS_CODEC`         | enables SQLCipher encryption hooks                    |
| `SQLCIPHER_CRYPTO_OPENSSL` | uses OpenSSL as the crypto provider                   |
| `SQLITE_ENABLE_FTS5`       | full-text search                                      |
| `SQLITE_THREADSAFE`        | `2` (multi-thread, separate connections per thread) |

OpenSSL is pulled in via the Android NDK prefab (`com.android.ndk.thirdparty:openssl:1.1.1l-beta-1`), so no manual OpenSSL install is needed on the device or build machine.

## Using encryption from NativeScript

```typescript
const db = await Sqlite.open({
  name: 'secure.db',
  encryptionKey: 'my-secret-passphrase',
});
```

On a `bundled` build the key is silently ignored.  On a `sqlcipher` build it encrypts/decrypts the database file using AES-256-CBC.
