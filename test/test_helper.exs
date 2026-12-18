# No test reaches a provider: `claude` and `codex` on PATH are stand-ins
# (set in config/test.exs). This checks it and clears the call log.
Fio.FakeProviders.install!()

# The fake agent backend keeps conversations in ETS; create the table here so
# it is owned by a process that lives for the whole run, not by a turn.
Fio.Test.FakeAgentBackend.table()

ExUnit.start()
Ecto.Adapters.SQL.Sandbox.mode(Fio.Repo, :manual)
