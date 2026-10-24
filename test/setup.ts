// Git exports GIT_DIR, GIT_INDEX_FILE and friends to hooks. Under the pre-push hook, any test
// that runs git would otherwise act on the repository being pushed instead of its own
// scratch repo (this has set core.bare on a worker's base clone twice). Clear them for all.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) delete process.env[key];
}
