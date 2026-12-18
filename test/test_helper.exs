# No test reaches a provider: `claude` and `codex` on PATH are stand-ins.
Fio.FakeProviders.install!()

ExUnit.start()
Ecto.Adapters.SQL.Sandbox.mode(Fio.Repo, :manual)
