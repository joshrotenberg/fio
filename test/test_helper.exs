# No test reaches a provider: `claude` and `codex` on PATH are stand-ins
# (set in config/test.exs). This checks it and clears the call log.
Fio.FakeProviders.install!()

ExUnit.start()
Ecto.Adapters.SQL.Sandbox.mode(Fio.Repo, :manual)
