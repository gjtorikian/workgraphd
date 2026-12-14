/**
 * The environment for a Pi process that the board starts.
 *
 * `npm start` sets `NODE_ENV=production` for the board itself. Pi gives its
 * environment to each command that it runs in a project. With that value,
 * `npm ci` installs no devDependencies and React has no `act`, so the tests
 * of a project fail for a cause that is not in its code.
 *
 * `extra` is applied last. Thus a `NODE_ENV` from the launch configuration
 * or from a project still gets to Pi.
 */
export function piEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_ENV;
  return { ...env, ...extra };
}
