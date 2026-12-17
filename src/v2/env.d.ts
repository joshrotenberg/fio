interface ImportMetaEnv {
  /** regia's service, for example http://127.0.0.1:8640. Unset = fake data. */
  readonly VITE_REGIA_URL?: string;
  /** Bearer credential for regia's service. */
  readonly VITE_REGIA_TOKEN?: string;
}
