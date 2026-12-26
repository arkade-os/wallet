use rusqlite::{
    hooks::{AuthAction, AuthContext, Authorization},
    params_from_iter,
    types::{Value as SqlValue, ValueRef},
    Connection, OpenFlags, Statement,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{plugin::TauriPlugin, AppHandle, Manager, Runtime};

const UNAVAILABLE: &str = "Wallet storage unavailable";
// The page shows its own text for these two. Everything else ends up in its log.
const INVALID_BACKUP: &str = "INVALID_BACKUP";
const NOT_EMPTY: &str = "NOT_EMPTY";

struct Databases {
    directory: PathBuf,
    connections: Mutex<HashMap<String, Arc<Mutex<Connection>>>>,
}

/// `sql` keeps the schema that the rows were written with. To the SDK a restored store looks like
/// one left by an app update, so its own migrations bring an older backup up to date.
#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Table {
    sql: String,
    columns: Vec<String>,
    rows: Vec<Vec<Value>>,
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    version: u32,
    namespace: String,
    tables: BTreeMap<String, Table>,
}

impl Snapshot {
    fn sorted(mut self) -> Self {
        for table in self.tables.values_mut() {
            table
                .rows
                .sort_by_cached_key(|row| Value::from(row.clone()).to_string());
        }
        self
    }

    fn is_empty(&self) -> bool {
        self.tables.values().all(|table| table.rows.is_empty())
    }
}

fn failed(what: &'static str) -> impl Fn(rusqlite::Error) -> String {
    move |error| {
        let code = error.sqlite_extended_error_code().unwrap_or_default();
        format!("{what} (SQLite {code})")
    }
}

fn quoted(identifier: &str) -> String {
    format!("\"{}\"", identifier.replace('"', "\"\""))
}

fn table_names(connection: &Connection) -> Result<Vec<String>, String> {
    connection
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .and_then(|mut statement| statement.query_map([], |row| row.get(0))?.collect())
        .map_err(failed("Unable to inspect wallet storage"))
}

fn capture(connection: &Connection, namespace: &str) -> Result<Snapshot, String> {
    // The SDK recreates its indexes when each repository opens. No trigger SQL travels in a backup.
    let mut tables = BTreeMap::new();
    for name in table_names(connection)? {
        let sql = connection
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
                [&name],
                |row| row.get(0),
            )
            .map_err(failed("Unable to inspect wallet storage"))?;
        let (columns, rows) = read(
            connection,
            &format!("SELECT * FROM {}", quoted(&name)),
            vec![],
        )?;
        tables.insert(name, Table { sql, columns, rows });
    }
    let snapshot = Snapshot {
        version: 1,
        namespace: namespace.into(),
        tables,
    };
    Ok(snapshot.sorted())
}

fn load(connection: &Connection, snapshot: &Snapshot) -> Result<(), String> {
    for name in table_names(connection)? {
        write(connection, &format!("DROP TABLE {}", quoted(&name)), vec![])?;
    }
    for (name, table) in &snapshot.tables {
        write(connection, &table.sql, vec![])?;
        let columns: Vec<_> = table.columns.iter().map(|column| quoted(column)).collect();
        let insert = format!(
            "INSERT INTO {} ({}) VALUES ({})",
            quoted(name),
            columns.join(","),
            vec!["?"; columns.len()].join(",")
        );
        for row in &table.rows {
            write(connection, &insert, row.clone())?;
        }
    }
    Ok(())
}

/// Loads the backup into memory first, so that SQLite itself checks its tables, types and keys.
fn validate_import(namespace: &str, snapshot: &Snapshot) -> Result<(), String> {
    let plain = |table: &Table| table.sql.starts_with("CREATE TABLE ");
    if snapshot.version != 1
        || snapshot.namespace != namespace
        || snapshot.tables.is_empty()
        || !snapshot.tables.values().all(plain)
    {
        return Err(INVALID_BACKUP.into());
    }
    let mut preview =
        Connection::open_in_memory().map_err(failed("Unable to validate wallet state"))?;
    configure(&mut preview)?;
    load(&preview, snapshot).map_err(|error| format!("{INVALID_BACKUP}: {error}"))?;
    if capture(&preview, namespace)? != *snapshot {
        return Err(INVALID_BACKUP.into());
    }
    Ok(())
}

/// Returns whether an interrupted attempt already restored this same backup.
fn already_restored(
    connection: &Connection,
    namespace: &str,
    snapshot: &Snapshot,
) -> Result<bool, String> {
    let current = capture(connection, namespace)?;
    if current.is_empty() {
        return Ok(false);
    }
    if current != *snapshot {
        return Err(NOT_EMPTY.into());
    }
    Ok(true)
}

fn restore_connection(
    connection: &Connection,
    namespace: &str,
    snapshot: &Snapshot,
) -> Result<(), String> {
    if !connection.is_autocommit() {
        return Err("Wait for the active wallet operation before restoring".into());
    }
    validate_import(namespace, snapshot)?;
    connection
        .execute_batch("BEGIN IMMEDIATE")
        .map_err(failed("Unable to start wallet state restore"))?;
    let result = already_restored(connection, namespace, snapshot)
        .and_then(|done| match done {
            true => Ok(()),
            false => load(connection, snapshot),
        })
        .and_then(|()| {
            connection
                .execute_batch("COMMIT")
                .map_err(failed("Unable to commit wallet state restore"))
        });
    if result.is_err() {
        let _ = connection.execute_batch("ROLLBACK");
    }
    result
}

fn valid_namespace(namespace: &str) -> bool {
    let Some(suffix) = namespace.strip_prefix("arkade-native-") else {
        return false;
    };
    let Some((network, key)) = suffix.split_once('-') else {
        return false;
    };
    matches!(
        network,
        "bitcoin" | "testnet" | "signet" | "mutinynet" | "regtest"
    ) && key.len() == 66
        && (key.starts_with("02") || key.starts_with("03"))
        && key
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

// The SDK repositories create, extend and rebuild their own tables on start, so the page needs DDL.
// The limit is one database file per wallet: no ATTACH, no PRAGMA except table_info, no extensions.
fn authorize(context: AuthContext<'_>) -> Authorization {
    match context.action {
        AuthAction::Attach { .. } | AuthAction::Detach { .. } | AuthAction::Unknown { .. } => {
            Authorization::Deny
        }
        AuthAction::Pragma { pragma_name, .. } if pragma_name != "table_info" => {
            Authorization::Deny
        }
        AuthAction::Function { function_name }
            if function_name.eq_ignore_ascii_case("load_extension") =>
        {
            Authorization::Deny
        }
        _ => Authorization::Allow,
    }
}

fn configure(connection: &mut Connection) -> Result<(), String> {
    const FAILED: &str = "Unable to configure wallet storage";
    connection
        .busy_timeout(Duration::from_secs(5))
        .map_err(failed(FAILED))?;
    // secure_delete overwrites rows when the user resets the wallet.
    connection
        .execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
             PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;",
        )
        .map_err(failed(FAILED))?;
    connection
        .authorizer(Some(authorize))
        .map_err(failed(FAILED))
}

fn create_private_directory(path: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

impl Databases {
    fn require_no_other_wallet(&self, namespace: &str) -> Result<(), String> {
        const FAILED: &str = "Unable to inspect existing wallet profiles";
        let entries = match std::fs::read_dir(&self.directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(FAILED.into()),
        };
        for entry in entries {
            let path = entry.map_err(|_| FAILED)?.path();
            if path.extension().and_then(|extension| extension.to_str()) != Some("sqlite") {
                continue;
            }
            let name = path
                .file_stem()
                .and_then(|name| name.to_str())
                .ok_or(FAILED)?;
            if name == namespace {
                continue;
            }
            if !valid_namespace(name) {
                return Err(NOT_EMPTY.into());
            }
            let other = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(failed(FAILED))?;
            for table in table_names(&other)? {
                let populated: bool = other
                    .query_row(
                        &format!("SELECT EXISTS(SELECT 1 FROM {})", quoted(&table)),
                        [],
                        |row| row.get(0),
                    )
                    .map_err(failed(FAILED))?;
                if populated {
                    return Err(NOT_EMPTY.into());
                }
            }
        }
        Ok(())
    }

    fn connection(&self, namespace: &str) -> Result<Arc<Mutex<Connection>>, String> {
        if !valid_namespace(namespace) {
            return Err("Invalid wallet storage namespace".into());
        }
        let mut connections = self.connections.lock().map_err(|_| UNAVAILABLE)?;
        if let Some(connection) = connections.get(namespace) {
            return Ok(Arc::clone(connection));
        }
        create_private_directory(&self.directory).map_err(|_| "Unable to create wallet storage")?;
        let mut connection = Connection::open(self.directory.join(format!("{namespace}.sqlite")))
            .map_err(failed("Unable to open wallet storage"))?;
        configure(&mut connection)?;
        let connection = Arc::new(Mutex::new(connection));
        connections.insert(namespace.to_owned(), Arc::clone(&connection));
        Ok(connection)
    }

    /// Deletes every wallet database, also those that no stored wallet names any more.
    fn erase(&self) -> Result<(), String> {
        let mut connections = self.connections.lock().map_err(|_| UNAVAILABLE)?;
        // Closes the files first: Windows does not delete an open one.
        connections.clear();
        match std::fs::remove_dir_all(&self.directory) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                Err("Unable to delete wallet storage".into())
            }
            _ => Ok(()),
        }
    }
}

fn parameters(values: Vec<Value>) -> Result<Vec<SqlValue>, String> {
    if values.len() > 32766 {
        return Err("Too many storage parameters".into());
    }
    values
        .into_iter()
        .map(|value| match value {
            Value::Null => Ok(SqlValue::Null),
            Value::Bool(value) => Ok(SqlValue::Integer(i64::from(value))),
            Value::String(value) => Ok(SqlValue::Text(value)),
            Value::Number(value) => {
                if let Some(integer) = value.as_i64() {
                    if integer.unsigned_abs() > 9_007_199_254_740_991 {
                        return Err("Unsafe storage integer".into());
                    }
                    Ok(SqlValue::Integer(integer))
                } else {
                    value
                        .as_f64()
                        .filter(|number| {
                            number.is_finite() && number.abs() <= 9_007_199_254_740_991.0
                        })
                        .map(SqlValue::Real)
                        .ok_or_else(|| "Invalid storage number".into())
                }
            }
            _ => Err("Invalid storage parameter".into()),
        })
        .collect()
}

fn prepare<'a>(connection: &'a Connection, sql: &str) -> Result<Statement<'a>, String> {
    if sql.is_empty() || sql.len() > 2_000_000 {
        return Err("Invalid storage statement".into());
    }
    connection
        .prepare(sql)
        .map_err(failed("Unable to prepare wallet storage operation"))
}

fn write(connection: &Connection, sql: &str, values: Vec<Value>) -> Result<(), String> {
    prepare(connection, sql)?
        .execute(params_from_iter(parameters(values)?))
        .map(|_| ())
        .map_err(failed("Wallet storage operation failed"))
}

fn read(
    connection: &Connection,
    sql: &str,
    values: Vec<Value>,
) -> Result<(Vec<String>, Vec<Vec<Value>>), String> {
    const FAILED: &str = "Wallet storage read failed";
    let mut statement = prepare(connection, sql)?;
    if !statement.readonly() {
        return Err("Storage reads must be read-only".into());
    }
    let columns: Vec<String> = statement.column_names().map(str::to_owned).collect();
    let mut cursor = statement
        .query(params_from_iter(parameters(values)?))
        .map_err(failed(FAILED))?;
    let mut rows = Vec::new();
    while let Some(row) = cursor.next().map_err(failed(FAILED))? {
        if rows.len() == 100_000 {
            return Err("Storage result exceeded the page limit".into());
        }
        let values = (0..columns.len())
            .map(|index| match row.get_ref(index).map_err(failed(FAILED))? {
                ValueRef::Null => Ok(Value::Null),
                ValueRef::Integer(value) if value.unsigned_abs() > 9_007_199_254_740_991 => {
                    Err("Unsafe stored integer".into())
                }
                ValueRef::Integer(value) => Ok(Value::from(value)),
                ValueRef::Real(value) => Ok(Value::from(value)),
                ValueRef::Text(value) => std::str::from_utf8(value)
                    .map(Value::from)
                    .map_err(|_| "Invalid storage text".into()),
                ValueRef::Blob(_) => Err("Binary storage values must use the SDK encoding".into()),
            })
            .collect::<Result<_, String>>()?;
        rows.push(values);
    }
    Ok((columns, rows))
}

async fn with_connection<R: Runtime, T: Send + 'static>(
    app: AppHandle<R>,
    namespace: String,
    work: impl FnOnce(&Databases, &Connection, &str) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let databases = app.state::<Databases>();
        let connection = databases.connection(&namespace)?;
        let connection = connection.lock().map_err(|_| UNAVAILABLE)?;
        work(&databases, &connection, &namespace)
    })
    .await
    .map_err(|_| "Wallet storage operation interrupted".to_owned())?
}

fn parse(snapshot: &str) -> Result<Snapshot, String> {
    serde_json::from_str::<Snapshot>(snapshot)
        .map(Snapshot::sorted)
        .map_err(|_| INVALID_BACKUP.into())
}

#[tauri::command]
async fn run<R: Runtime>(
    app: AppHandle<R>,
    namespace: String,
    sql: String,
    values: Vec<Value>,
) -> Result<(), String> {
    with_connection(app, namespace, move |_, connection, _| {
        write(connection, &sql, values)
    })
    .await
}

#[tauri::command]
async fn all<R: Runtime>(
    app: AppHandle<R>,
    namespace: String,
    sql: String,
    values: Vec<Value>,
) -> Result<Vec<Map<String, Value>>, String> {
    with_connection(app, namespace, move |_, connection, _| {
        let (columns, rows) = read(connection, &sql, values)?;
        Ok(rows
            .into_iter()
            .map(|row| columns.iter().cloned().zip(row).collect())
            .collect())
    })
    .await
}

/// The page calls this inside its own transaction, behind the writes that the SDK has queued.
/// It keeps the text as it is, so no value passes through JavaScript's number type.
#[tauri::command]
async fn snapshot<R: Runtime>(app: AppHandle<R>, namespace: String) -> Result<String, String> {
    with_connection(app, namespace, |_, connection, namespace| {
        serde_json::to_string(&capture(connection, namespace)?)
            .map_err(|_| "Unable to encode wallet state".into())
    })
    .await
}

#[tauri::command]
async fn validate_snapshot<R: Runtime>(
    app: AppHandle<R>,
    namespace: String,
    snapshot: String,
) -> Result<(), String> {
    with_connection(app, namespace, move |databases, connection, namespace| {
        let snapshot = parse(&snapshot)?;
        databases.require_no_other_wallet(namespace)?;
        validate_import(namespace, &snapshot)?;
        already_restored(connection, namespace, &snapshot).map(|_| ())
    })
    .await
}

#[tauri::command]
async fn restore<R: Runtime>(
    app: AppHandle<R>,
    namespace: String,
    snapshot: String,
) -> Result<(), String> {
    with_connection(app, namespace, move |databases, connection, namespace| {
        databases.require_no_other_wallet(namespace)?;
        restore_connection(connection, namespace, &parse(&snapshot)?)
    })
    .await
}

#[tauri::command]
async fn erase<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<Databases>().erase())
        .await
        .map_err(|_| "Wallet storage operation interrupted".to_owned())?
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("wallet-sql")
        .invoke_handler(tauri::generate_handler![
            run,
            all,
            snapshot,
            validate_snapshot,
            restore,
            erase
        ])
        .setup(|app, _| {
            app.manage(Databases {
                directory: app.path().app_local_data_dir()?.join("wallets"),
                connections: Mutex::new(HashMap::new()),
            });
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn namespace(network: &str) -> String {
        format!("arkade-native-{network}-02{}", "ab".repeat(32))
    }

    fn database(schema: &str) -> Connection {
        let mut connection = Connection::open_in_memory().unwrap();
        configure(&mut connection).unwrap();
        connection.execute_batch(schema).unwrap();
        connection
    }

    fn wallet_database() -> Connection {
        database(
            "CREATE TABLE ark_contracts (id TEXT PRIMARY KEY, payload TEXT);
             CREATE TABLE ark_intents (id TEXT PRIMARY KEY, payload TEXT);
             CREATE TABLE ark_utxos (id TEXT PRIMARY KEY, payload TEXT);",
        )
    }

    fn count(connection: &Connection, table: &str) -> Value {
        read(connection, &format!("SELECT COUNT(*) FROM {table}"), vec![])
            .unwrap()
            .1[0][0]
            .clone()
    }

    fn reload(snapshot: &Snapshot) -> Snapshot {
        parse(&serde_json::to_string(snapshot).unwrap()).unwrap()
    }

    struct Directory(PathBuf);
    impl Directory {
        fn new(name: &str) -> Self {
            Self(std::env::temp_dir().join(format!("arkade-sql-{name}-{}", std::process::id())))
        }
        fn open(&self) -> Databases {
            Databases {
                directory: self.0.clone(),
                connections: Mutex::new(HashMap::new()),
            }
        }
    }
    impl Drop for Directory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn snapshot_restores_every_table_and_allows_an_identical_retry() {
        let namespace = namespace("mutinynet");
        let source = wallet_database();
        source
            .execute_batch(
                "CREATE TABLE added_by_a_later_sdk (id INTEGER PRIMARY KEY, payload TEXT);
                 INSERT INTO added_by_a_later_sdk VALUES (7, 'kept');
                 INSERT INTO ark_contracts VALUES ('contract', 'claim preimage');
                 INSERT INTO ark_intents VALUES ('b', 'proof'), ('a', NULL);",
            )
            .unwrap();
        let snapshot = reload(&capture(&source, &namespace).unwrap());
        let destination = wallet_database();
        for _ in 0..2 {
            restore_connection(&destination, &namespace, &snapshot).unwrap();
            assert_eq!(capture(&destination, &namespace).unwrap(), snapshot);
        }
        write(
            &destination,
            "INSERT INTO ark_utxos VALUES ('new payment','value')",
            vec![],
        )
        .unwrap();
        assert_eq!(
            restore_connection(&destination, &namespace, &snapshot),
            Err(NOT_EMPTY.into())
        );
        assert_eq!(count(&destination, "ark_utxos"), json!(1));
    }

    #[test]
    fn older_backup_returns_with_its_own_schema_for_the_sdk_to_upgrade() {
        let namespace = namespace("mutinynet");
        let source = wallet_database();
        write(
            &source,
            "INSERT INTO ark_contracts VALUES ('contract','claim preimage')",
            vec![],
        )
        .unwrap();
        let snapshot = capture(&source, &namespace).unwrap();
        let destination = database(
            "CREATE TABLE ark_contracts (id TEXT PRIMARY KEY, scope TEXT NOT NULL, payload TEXT);
             CREATE INDEX contract_scope ON ark_contracts (scope);",
        );
        restore_connection(&destination, &namespace, &snapshot).unwrap();
        assert_eq!(
            read(&destination, "SELECT * FROM ark_contracts", vec![]).unwrap(),
            (
                vec!["id".into(), "payload".into()],
                vec![vec![json!("contract"), json!("claim preimage")]]
            )
        );
    }

    #[test]
    fn backup_validates_schema_namespace_and_values_before_any_import() {
        let namespace = namespace("mutinynet");
        let connection = wallet_database();
        let baseline = capture(&connection, &namespace).unwrap();
        let rejected = |change: &dyn Fn(&mut Value)| {
            let mut backup = serde_json::to_value(&baseline).unwrap();
            change(&mut backup);
            let result = parse(&backup.to_string())
                .and_then(|backup| restore_connection(&connection, &namespace, &backup));
            assert!(result.unwrap_err().starts_with(INVALID_BACKUP), "{backup}");
            assert_eq!(capture(&connection, &namespace).unwrap(), baseline);
            assert!(connection.is_autocommit());
        };
        rejected(&|backup| backup["namespace"] = json!("another wallet"));
        rejected(&|backup| backup["version"] = json!(2));
        rejected(&|backup| backup["tables"] = json!({}));
        rejected(&|backup| backup["tables"]["ark_contracts"]["extra"] = json!(true));
        for sql in [
            "DROP TABLE ark_utxos",
            "CREATE TABLE another (id TEXT PRIMARY KEY, payload TEXT)",
            "CREATE TABLE ark_contracts AS SELECT 'id' AS id, 'payload' AS payload",
            "CREATE TABLE ark_contracts (id TEXT, payload TEXT); DROP TABLE ark_utxos",
            "CREATE VIRTUAL TABLE ark_contracts USING fts5(id, payload)",
        ] {
            rejected(&|backup| backup["tables"]["ark_contracts"]["sql"] = json!(sql));
        }
        rejected(&|backup| {
            backup["tables"]["ark_contracts"]["columns"][0] = json!("id);DROP TABLE ark_utxos;--")
        });
        for rows in [
            json!([["key", {"not":"scalar"}]]),
            json!([["too short"]]),
            json!([["duplicate", "one"], ["duplicate", "two"]]),
            json!([[123, "wrong SQLite affinity"]]),
        ] {
            rejected(&|backup| backup["tables"]["ark_contracts"]["rows"] = rows.clone());
        }
    }

    #[test]
    fn failed_import_rolls_back_every_preceding_table() {
        let namespace = namespace("mutinynet");
        let source = wallet_database();
        source
            .execute_batch(
                "INSERT INTO ark_contracts VALUES ('first', 'copied first');
                 INSERT INTO ark_utxos VALUES ('last', 'rejected');",
            )
            .unwrap();
        let snapshot = capture(&source, &namespace).unwrap();
        let mut destination = wallet_database();
        let baseline = capture(&destination, &namespace).unwrap();
        destination
            .authorizer(Some(|context: AuthContext<'_>| match context.action {
                AuthAction::Insert {
                    table_name: "ark_utxos",
                } => Authorization::Deny,
                _ => Authorization::Allow,
            }))
            .unwrap();
        assert!(restore_connection(&destination, &namespace, &snapshot).is_err());
        assert_eq!(capture(&destination, &namespace).unwrap(), baseline);
        assert!(destination.is_autocommit());
    }

    #[test]
    fn backup_is_taken_but_never_restored_inside_a_transaction() {
        let namespace = namespace("mutinynet");
        let connection = wallet_database();
        write(&connection, "BEGIN IMMEDIATE", vec![]).unwrap();
        let snapshot = capture(&connection, &namespace).unwrap();
        assert!(restore_connection(&connection, &namespace, &snapshot).is_err());
        write(&connection, "ROLLBACK", vec![]).unwrap();
        restore_connection(&connection, &namespace, &snapshot).unwrap();
    }

    #[test]
    fn namespaces_cannot_escape_or_mix_networks() {
        assert!(valid_namespace(&namespace("mutinynet")));
        for name in [
            "../wallet",
            "arkade-native-bitcoin-../../elsewhere",
            "arkade-native-mainnet-02ab",
            "arkade-native-mutinynet-04ab",
        ] {
            assert!(!valid_namespace(name));
        }
    }

    #[test]
    fn bound_values_and_rollback_use_one_connection() {
        let connection = database("CREATE TABLE records (id TEXT PRIMARY KEY, payload TEXT);");
        let insert = "INSERT INTO records VALUES (?, ?)";
        write(&connection, "BEGIN IMMEDIATE", vec![]).unwrap();
        write(
            &connection,
            insert,
            vec![json!("id' OR 1=1--"), json!("private payload")],
        )
        .unwrap();
        assert_eq!(count(&connection, "records"), json!(1));
        write(&connection, "ROLLBACK", vec![]).unwrap();
        assert_eq!(count(&connection, "records"), json!(0));
        write(&connection, insert, vec![json!("saved"), json!("value")]).unwrap();
        assert_eq!(
            read(
                &connection,
                "SELECT payload FROM records WHERE id = ?",
                vec![json!("saved")]
            )
            .unwrap(),
            (vec!["payload".into()], vec![vec![json!("value")]])
        );
    }

    #[test]
    fn storage_enforces_foreign_keys_even_if_the_connection_default_is_off() {
        let mut connection = Connection::open_in_memory().unwrap();
        connection.execute_batch("PRAGMA foreign_keys=OFF").unwrap();
        configure(&mut connection).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE parent (id INTEGER PRIMARY KEY);
                 CREATE TABLE child (parent_id INTEGER REFERENCES parent(id));",
            )
            .unwrap();
        assert!(write(&connection, "PRAGMA foreign_keys=OFF", vec![]).is_err());
        let insert = "INSERT INTO child VALUES (1)";
        assert!(write(&connection, insert, vec![]).is_err());
        write(&connection, "INSERT INTO parent VALUES (1)", vec![]).unwrap();
        write(&connection, insert, vec![]).unwrap();
    }

    #[test]
    fn storage_cannot_attach_files_or_change_safety_pragmas() {
        let connection = database("");
        assert!(write(
            &connection,
            "ATTACH DATABASE ? AS outside",
            vec![json!(":memory:")]
        )
        .is_err());
        assert!(write(&connection, "PRAGMA synchronous=OFF", vec![]).is_err());
        assert!(read(&connection, "PRAGMA table_info(missing)", vec![]).is_ok());
        assert!(read(&connection, "DELETE FROM sqlite_master", vec![]).is_err());
        assert!(parameters(vec![json!({"key":"not a scalar"})]).is_err());
        assert!(parameters(vec![json!(9_007_199_254_740_992_i64)]).is_err());
    }

    #[test]
    fn errors_name_the_sqlite_code_without_the_stored_value() {
        let connection = database("CREATE TABLE records (id TEXT PRIMARY KEY);");
        let insert = |value| write(&connection, "INSERT INTO records VALUES (?)", vec![value]);
        insert(json!("claim preimage")).unwrap();
        assert_eq!(
            insert(json!("claim preimage")).unwrap_err(),
            "Wallet storage operation failed (SQLite 1555)"
        );
    }

    #[test]
    fn restore_refuses_while_another_wallet_has_data() {
        let directory = Directory::new("other");
        let databases = directory.open();
        let other = databases.connection(&namespace("regtest")).unwrap();
        let other = other.lock().unwrap();
        other
            .execute_batch("CREATE TABLE ark_wallet_state (payload TEXT)")
            .unwrap();
        let destination = namespace("mutinynet");
        assert!(databases.require_no_other_wallet(&destination).is_ok());
        write(
            &other,
            "INSERT INTO ark_wallet_state VALUES ('other wallet')",
            vec![],
        )
        .unwrap();
        assert_eq!(
            databases.require_no_other_wallet(&destination),
            Err(NOT_EMPTY.into())
        );
        assert!(databases
            .require_no_other_wallet(&namespace("regtest"))
            .is_ok());
    }

    #[test]
    fn wallet_files_survive_reopen_and_are_isolated_by_network_and_key() {
        let directory = Directory::new("reopen");
        {
            let databases = directory.open();
            let first = databases.connection(&namespace("mutinynet")).unwrap();
            assert!(Arc::ptr_eq(
                &first,
                &databases.connection(&namespace("mutinynet")).unwrap()
            ));
            first
                .lock()
                .unwrap()
                .execute_batch(
                    "CREATE TABLE ark_wallet_state (payload TEXT);
                     INSERT INTO ark_wallet_state VALUES ('persisted');",
                )
                .unwrap();
            let other = databases.connection(&namespace("regtest")).unwrap();
            assert_eq!(
                table_names(&other.lock().unwrap()).unwrap(),
                Vec::<String>::new()
            );
        }
        let reopened = directory
            .open()
            .connection(&namespace("mutinynet"))
            .unwrap();
        assert_eq!(
            read(
                &reopened.lock().unwrap(),
                "SELECT * FROM ark_wallet_state",
                vec![]
            )
            .unwrap()
            .1,
            vec![vec![json!("persisted")]]
        );
    }

    #[test]
    fn erase_removes_every_wallet_and_a_new_one_can_start() {
        let directory = Directory::new("erase");
        let databases = directory.open();
        assert!(databases.erase().is_ok());
        for network in ["mutinynet", "regtest"] {
            let connection = databases.connection(&namespace(network)).unwrap();
            let connection = connection.lock().unwrap();
            connection
                .execute_batch(
                    "CREATE TABLE ark_wallet_state (payload TEXT);
                     INSERT INTO ark_wallet_state VALUES ('old wallet');
                     BEGIN;",
                )
                .unwrap();
        }
        databases.erase().unwrap();
        assert!(databases
            .require_no_other_wallet(&namespace("bitcoin"))
            .is_ok());
        let restarted = databases.connection(&namespace("mutinynet")).unwrap();
        assert!(table_names(&restarted.lock().unwrap()).unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn wallet_folder_is_private_to_the_user() {
        use std::os::unix::fs::PermissionsExt;
        let directory = Directory::new("private");
        directory
            .open()
            .connection(&namespace("mutinynet"))
            .unwrap();
        let mode = std::fs::metadata(&directory.0)
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700);
    }
}
