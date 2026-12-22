'use strict';

const { open } = require('fs').promises;
const { join } = require('path');
const { flock, lockFile, configureWindowsLocks } = require('../Workers/file-lock');
const installationConfig = require('./legacy-config');
const installDependencies = require('./dependencies');
const retireRouter = require('./retire-router');

// Node can serve requests before PHP has run its migrations on an upgraded install.
async function ensureStalkerReleaseSchema(pool) {
  const connection = await pool.getConnection();
  const hasColumn = async () => (await connection.query("SHOW COLUMNS FROM vaultcast_stalker_library LIKE 'release_date'"))[0].length > 0;
  const hasIndex = async () => (await connection.query("SHOW INDEX FROM vaultcast_stalker_library WHERE Key_name='library_release'"))[0].length > 0;
  let locked = false;
  try {
    if (await hasColumn() && await hasIndex()) return;
    const [rows] = await connection.query("SELECT GET_LOCK('vaultcast_migrations', 30) AS acquired");
    if (Number(rows[0]?.acquired) !== 1) throw new Error('Database migration is still running');
    locked = true;
    if (!await hasColumn()) await connection.query('ALTER TABLE vaultcast_stalker_library ADD COLUMN release_date DATE NULL');
    if (!await hasIndex()) await connection.query('ALTER TABLE vaultcast_stalker_library ADD INDEX library_release(kind,release_date,id)');
  } finally {
    if (locked) await connection.query("SELECT RELEASE_LOCK('vaultcast_migrations')").catch(() => {});
    connection.release();
  }
}

module.exports = function applicationDatabase(root) {
  const operationLock = join(root, 'data/database-operation.lock');
  let packages;
  let current;
  let background;
  let initializing = false;
  let ready = false;
  let dependencyRetry = 0;
  let routerRetired = false;
  let retireRetry = 0;

  async function withLock(operation) {
    const file = await open(operationLock, 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return open(operationLock, 'a', 0o644);
    });
    try {
      await lockFile(file, 0, undefined, true);
      return await operation();
    } finally {
      await file.close();
    }
  }

  function poolFor({ base, ...config }) {
    const identity = JSON.stringify(config);
    if (current?.identity === identity) { current.base = base; return current.pool; }
    const previous = current;
    const pool = packages.mysql.createPool({
      ...config, host: config.host === 'localhost' ? '127.0.0.1' : config.host,
      charset: 'utf8mb4', connectionLimit: 2, maxIdle: 1, idleTimeout: 60000,
      waitForConnections: true, queueLimit: 4, connectTimeout: 5000, flags: '-LOCAL_FILES',
    });
    current = { identity, pool, base };
    if (previous) previous.pool.end().catch(() => {});
    return pool;
  }

  // Catalogue work must not occupy the connections used by viewer requests.
  function backgroundPoolFor({ base, ...config }) {
    const identity = JSON.stringify(config);
    if (background?.identity === identity) return background.pool;
    const previous = background;
    const pool = packages.mysql.createPool({
      ...config, host: config.host === 'localhost' ? '127.0.0.1' : config.host,
      charset: 'utf8mb4', connectionLimit: 2, maxIdle: 1, idleTimeout: 60000,
      waitForConnections: true, queueLimit: 8, connectTimeout: 5000, flags: '-LOCAL_FILES',
    });
    background = { identity, pool };
    if (previous) previous.pool.end().catch(() => {});
    return pool;
  }

  async function runWithPool(operation, backgroundWork = false) {
    if (!ready) throw new Error('Node application database unavailable');
    return withLock(async () => {
      let config;
      try { config = await installationConfig(root); }
      catch (error) { ready = false; throw error; }
      return operation(backgroundWork ? backgroundPoolFor(config) : poolFor(config), packages.bcrypt);
    });
  }

  async function initialize() {
    if (initializing || (!flock && process.platform !== 'win32')) return;
    if (ready) {
      if (!routerRetired && Date.now() >= retireRetry) {
        retireRetry = Date.now() + 60000;
        try { routerRetired = await retireRouter(root); }
        catch (error) { console.warn('Could not retire the old development router:', error.message); }
      }
      return;
    }
    initializing = true;
    try {
      const config = await installationConfig(root);
      if (!packages) {
        if (Date.now() < dependencyRetry) return;
        dependencyRetry = Date.now() + 300000;
        packages = await installDependencies(root);
        if (process.platform === 'win32') configureWindowsLocks(packages.fileLocks);
      }
      await withLock(async () => {
        const pool = poolFor(config);
        await pool.execute('SELECT name FROM vaultcast_documents WHERE name=?', ['settings']);
        await pool.execute('SELECT token_hash FROM vaultcast_sessions LIMIT 0');
        await pool.execute('SELECT password_hash FROM vaultcast_users LIMIT 0');
        await ensureStalkerReleaseSchema(pool);
        ready = true;
      });
    } catch (error) {
      // An unconfigured or updating instance can continue to use its existing routes.
      ready = false;
    } finally {
      initializing = false;
    }
  }

  void initialize();
  if (flock || process.platform === 'win32') setInterval(initialize, 10000).unref();
  return {
    ready: () => ready,
    base: () => current?.base ?? '/',
    services: () => packages,
    run: operation => runWithPool(operation),
    runBackground: operation => runWithPool(operation, true),
  };
};
