/**
 * A connection string, taken apart and put back together.
 *
 * One box asking for `postgres://user:password@host:5432/db  or  /path/to/file.db`
 * is fine if you already know the shape and unhelpful if you do not — and the
 * people most likely not to know are the ones a tool like this is for. It is
 * also the box that quietly encourages the worst habit available: typing a
 * password into a string that then travels wherever the string travels.
 *
 * So the dialog offers both, and this is the part that lets them be the same
 * thing rather than two forms that disagree. Pure — no DOM, no state — so the
 * fiddly half can be tested directly, which it needs to be: the fiddly half
 * is percent-encoding and it is where a password containing `@` turns into a
 * connection to a host that does not exist.
 */

/** What each driver assumes when a port is not given. */
export const DEFAULT_PORTS = { postgres: 5432, mysql: 3306, mariadb: 3306, mssql: 1433, clickhouse: 8123 };

/** The drivers a connection can name, in the order the picker offers them. */
export const DRIVERS = ['postgres', 'sqlite', 'mysql', 'mariadb', 'duckdb', 'mssql', 'clickhouse'];

const FILE_DRIVERS = new Set(['sqlite', 'duckdb']);
const DUCKDB_FILE_RE = /\.(?:duckdb|ddb|parquet|pq)$/i;

const EMPTY = {
  driver: 'postgres',
  host: '',
  port: '',
  database: '',
  user: '',
  password: '',
  params: '',
  file: '',
};

/**
 * Take a connection string apart.
 *
 * A SQLite or DuckDB/Parquet target is a file path with no host/user structure,
 * so it comes back as `{ driver, file }` and nothing else — pretending a file
 * path has a host and a user would be inventing fields to fill boxes with.
 *
 * Anything unparseable comes back as the empty shape rather than throwing:
 * this runs on a keystroke while someone is halfway through typing, and a
 * half-typed URL is the normal state of the box, not an error.
 */
export function parseConnectionUrl(url) {
  const text = String(url ?? '').trim();
  if (!text) return { ...EMPTY };

  /* `duckdb:<path>` or a bare `.duckdb` / `.parquet` path belongs to DuckDB. */
  if (/^duckdb:/i.test(text) || (!/^[a-z][\w+.-]*:\/\//i.test(text) && DUCKDB_FILE_RE.test(text))) {
    return { ...EMPTY, driver: 'duckdb', file: text.replace(/^duckdb:(\/\/)?/i, '') };
  }

  /* No scheme means a file, which is how SQLite is named everywhere else in
     this tool. `sqlite:` is accepted because people write it. */
  if (!/^[a-z][\w+.-]*:\/\//i.test(text)) {
    return { ...EMPTY, driver: 'sqlite', file: text.replace(/^sqlite:(\/\/)?/i, '') };
  }

  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { ...EMPTY };
  }

  const rawDriver = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (rawDriver === 'sqlite') return { ...EMPTY, driver: 'sqlite', file: parsed.pathname };
  if (rawDriver === 'duckdb') return { ...EMPTY, driver: 'duckdb', file: parsed.pathname };
  const normalized =
    rawDriver === 'postgresql'
      ? 'postgres'
      : rawDriver === 'sqlserver'
        ? 'mssql'
        : rawDriver === 'ch' ||
            rawDriver === 'clickhouse+http' ||
            rawDriver === 'clickhouse+https' ||
            rawDriver === 'ch+http' ||
            rawDriver === 'ch+https'
          ? 'clickhouse'
          : rawDriver;
  const driver = DRIVERS.includes(normalized) ? normalized : 'postgres';

  const safeDecode = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };

  return {
    driver,
    host: parsed.hostname,
    /* Blank when it is the driver's own default: a port box reading 5432 on
       every Postgres connection is a box nobody reads, and one that has to be
       cleared to mean "whatever the default is". */
    port: parsed.port && Number(parsed.port) !== DEFAULT_PORTS[/** @type {keyof typeof DEFAULT_PORTS} */ (driver)] ? parsed.port : '',
    database: safeDecode(parsed.pathname.replace(/^\//, '')),
    user: safeDecode(parsed.username),
    password: safeDecode(parsed.password),
    /* Kept whole and handed back unchanged. `?sslmode=require` is not
       decoration — dropping it on a round trip through this form would turn a
       verified connection into a plaintext one, silently. */
    params: parsed.search.replace(/^\?/, ''),
    file: '',
  };
}

/**
 * `${VAR}` and `$VAR`, the two spellings `expandEnv` accepts.
 *
 * Global, because a value may be part literal and part reference —
 * `prefix-${TOKEN}` is a thing people write — and the encoder below walks the
 * matches rather than testing the whole string.
 */
const ENV_REFERENCE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g;

/**
 * Encode a URL part, leaving any environment reference in it alone.
 *
 * This is the difference between a form that supports the arrangement the
 * documentation recommends first and one that quietly destroys it.
 * `encodeURIComponent('${PROD_PASSWORD}')` is `%24%7BPROD_PASSWORD%7D`, which
 * `expandEnv` does not match — so typing a reference into the password box
 * produced a connection whose password was the literal characters of the
 * reference, with nothing on screen to say so.
 *
 * Everything that is not a reference is still encoded, because the reason
 * this function exists at all is passwords containing `@` and `:`.
 */
function encodePart(value) {
  const text = String(value ?? '');
  let out = '';
  let at = 0;
  for (const match of text.matchAll(ENV_REFERENCE)) {
    out += encodeURIComponent(text.slice(at, match.index)) + match[0];
    at = match.index + match[0].length;
  }
  return out + encodeURIComponent(text.slice(at));
}

/**
 * Whether this is a server URL with its `://` missing.
 *
 * Anything without a scheme is read as a file path, because that is how
 * SQLite is named everywhere in this tool — and that is right for
 * `./data/app.db` and wrong for `postgres@127.0.0.1/tablewalk`, which is
 * exactly what tablewalk itself prints as a connection's name. Copying what
 * the app showed you and pasting it back got "unable to open database file",
 * which is SQLite's honest answer to a question nobody meant to ask.
 *
 * An `@` before the first `/` is the tell, and a narrow one: a file path
 * essentially never has one, and a `user@host` almost always does. It is
 * deliberately not a guess at *which* driver — that is the one thing the
 * string does not say, so it is the one thing worth asking about.
 */
export function looksSchemeless(url) {
  const text = String(url ?? '').trim();
  if (!text || /^[a-z][\w+.-]*:\/\//i.test(text)) return false;
  return /^[^/\s@]+@[^/\s@]+/.test(text);
}

/** Whether a value is, or contains, an environment reference. */
export function isEnvReference(value) {
  return new RegExp(ENV_REFERENCE.source).test(String(value ?? ''));
}

/**
 * Put one back together.
 *
 * Every part is encoded on the way in, which is the whole reason this is a
 * function rather than a template string: a password of `p@ss:word` written
 * straight into `user:p@ss:word@host` names the host `word@host` and the
 * failure reads as "could not connect" rather than "your password has an @
 * in it".
 */
/** Whether a driver names a local file/directory rather than a network host. */
export function isFileDriver(driver) {
  return FILE_DRIVERS.has(String(driver ?? '').toLowerCase());
}

export function buildConnectionUrl(parts) {
  const p = { ...EMPTY, ...parts };
  if (p.driver === 'sqlite') return String(p.file ?? '').trim();
  if (p.driver === 'duckdb') {
    const file = String(p.file ?? '').trim();
    if (!file) return '';
    return DUCKDB_FILE_RE.test(file) || /^duckdb:/i.test(file) ? file : `duckdb:${file}`;
  }

  const host = String(p.host ?? '').trim();
  if (!host) return '';

  const auth = p.user ? `${encodePart(p.user)}${p.password ? `:${encodePart(p.password)}` : ''}@` : '';
  const port = String(p.port ?? '').trim();
  const database = String(p.database ?? '').trim();
  const params = String(p.params ?? '')
    .trim()
    .replace(/^\?/, '');

  return `${p.driver}://${auth}${host}${port ? `:${port}` : ''}` + `/${encodePart(database)}` + `${params ? `?${params}` : ''}`;
}

/**
 * The same string with the password replaced by dots.
 *
 * For the preview, which exists so someone can check the URL they are about
 * to save — and checking it should not require the secret to be sitting on
 * screen where a shoulder, a screen share or a screenshot can reach it. The
 * dots are a fixed width so the length is not a hint either.
 */
export function redactConnectionUrl(url) {
  const text = String(url ?? '');
  /* Read the authority directly rather than through `new URL(text)`, which
     throws when host or port holds `${DB_HOST}` and would otherwise return
     the literal password unmasked. */
  const matched = /^([a-z][\w+.-]*:\/\/)([^/?#]*)(.*)$/i.exec(text);
  if (!matched) return text;
  const [, scheme, authority, tail] = matched;
  const at = authority.lastIndexOf('@');
  if (at < 0) return text;
  const userinfo = authority.slice(0, at);
  const hostPort = authority.slice(at + 1);
  const colon = userinfo.indexOf(':');
  if (colon < 0) return text;
  const user = userinfo.slice(0, colon);
  const password = userinfo.slice(colon + 1);
  if (!password) return text;
  let decoded = password;
  try {
    decoded = decodeURIComponent(password);
  } catch {
    /* Keep raw text if partially percent-encoded while typing. */
  }
  /* A reference is not a secret. `${PROD_PASSWORD}` names a variable and
     reveals nothing, and it is the one part of the URL worth reading back
     carefully — hiding it would take away the only way to notice the
     variable name is misspelled. */
  if (isEnvReference(decoded)) return text;
  return `${scheme}${user}:••••••@${hostPort}${tail}`;
}
