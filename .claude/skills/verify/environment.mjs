/** Verification must not inherit credentials or service configuration from the caller. */
export function serverEnvironment(parent, { database, schema, user, port, key }) {
  const env = Object.fromEntries(Object.entries(parent).filter(([name]) =>
    /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LANGUAGE|TZ|SYSTEMROOT|WINDIR|CHOKIDAR_USEPOLLING|CHOKIDAR_INTERVAL|VITE_CONFIG_NATIVE_IGNORE_WARNING)$/.test(name) || name.startsWith('LC_'),
  ));
  if (!schema) return env;
  const host = new URL(database).hostname;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) throw new Error('verification requires a loopback database');
  return {
    ...env,
    ATLAS_DATABASE_URL: database,
    ATLAS_SCHEMA: schema,
    ATLAS_TOPIC_SECRET: `verify-${key}`,
    ATLAS_REALTIME: 'off',
    ATLAS_DEV_AS: user,
    ATLAS_PUBLIC_URL: `http://127.0.0.1:${port}`,
    WORKOS_CLIENT_ID: 'client_verify',
  };
}
