defmodule Fio.SystemTest do
  use Fio.MCPCase

  import Phoenix.ConnTest, only: [get: 2]
  import Phoenix.LiveViewTest

  alias Fio.System.ProviderCheck

  @endpoint FioWeb.Endpoint

  setup do
    Fio.FakeProviders.reset()
    :persistent_term.erase({Fio.System, :doctor})
    :persistent_term.erase({Fio.System, :last_status})

    on_exit(fn ->
      System.delete_env("FIO_FAKE_PROVIDER_EXIT")
      System.delete_env("FIO_FAKE_PROVIDER_SLEEP")
    end)

    :ok
  end

  defp logged_in! do
    Fio.FakeProviders.reply("claude", ~s({"loggedIn": true, "authMethod": "fake"}))
    Fio.FakeProviders.reply("codex", "Logged in using a fake\n")
  end

  defp check(payload, name), do: Enum.find(payload["checks"], &(&1["name"] == name))

  test "passes when every backend is installed and logged in" do
    logged_in!()

    assert %{"ok" => true, "status" => "pass", "backends" => ["claude", "codex"]} =
             payload = payload!(call_tool("system_doctor"))

    assert %{"status" => "pass", "message" => "logged in"} =
             check(payload, "backend:claude")

    assert %{"status" => "pass"} = check(payload, "backend:codex")
    # The checks asked the tools for login status and never started a turn.
    assert ["claude", "auth", "status", "--json"] in Fio.FakeProviders.calls()
    assert ["codex", "login", "status"] in Fio.FakeProviders.calls()
  end

  test "a logged-out provider fails the check and the whole status" do
    logged_in!()
    Fio.FakeProviders.reply("claude", ~s({"loggedIn": false}))

    payload = payload!(call_tool("system_doctor", %{}, access: :scoped))
    assert payload["status"] == "fail"
    assert %{"status" => "fail", "message" => message} = check(payload, "backend:claude")
    assert message =~ "logged out"
  end

  test "a non-zero exit from the status command fails the check" do
    logged_in!()
    System.put_env("FIO_FAKE_PROVIDER_EXIT", "1")

    payload = payload!(call_tool("system_doctor"))
    assert %{"status" => "fail"} = check(payload, "backend:codex")
    assert %{"status" => "fail"} = check(payload, "backend:claude")
  end

  defmodule ExitingCheck do
    def check, do: exit(:boom)
  end

  test "a check that exits fails that check and does not take the caller down" do
    logged_in!()
    original = Application.get_env(:fio, Fio.System)

    Application.put_env(:fio, Fio.System,
      provider_checks: %{"claude" => ExitingCheck, "codex" => Fio.System.Checks.Codex}
    )

    on_exit(fn -> Application.put_env(:fio, Fio.System, original) end)

    payload = payload!(call_tool("system_doctor"))
    assert %{"status" => "fail", "message" => "check crashed"} = check(payload, "backend:claude")
    assert %{"status" => "pass"} = check(payload, "backend:codex")
  end

  test "a backend without a check is unknown, not failing" do
    logged_in!()
    original = Application.get_env(:fio, Fio.System)

    Application.put_env(:fio, Fio.System,
      provider_checks: %{"claude" => Fio.System.Checks.Claude}
    )

    on_exit(fn -> Application.put_env(:fio, Fio.System, original) end)

    payload = payload!(call_tool("system_doctor"))
    assert payload["status"] == "pass"
    assert %{"status" => "unknown"} = check(payload, "backend:codex")
  end

  test "backends left out by enabled_backends are not checked" do
    logged_in!()
    original = Application.get_env(:fio, Fio.Agents)
    Application.put_env(:fio, Fio.Agents, Keyword.put(original, :enabled_backends, ["claude"]))
    on_exit(fn -> Application.put_env(:fio, Fio.Agents, original) end)

    payload = payload!(call_tool("system_doctor"))
    assert %{"status" => "pass", "backends" => ["claude"]} = payload
    refute check(payload, "backend:codex")
  end

  test "the codex check reports its logged-in line" do
    logged_in!()
    Fio.FakeProviders.reply("codex", "WARNING: something\nLogged in using ChatGPT\ntrailer\n")

    assert %{"message" => "Logged in using ChatGPT"} =
             check(payload!(call_tool("system_doctor")), "backend:codex")
  end

  defp gone?(os_pid) do
    {_, status} = System.cmd("kill", ["-0", os_pid], stderr_to_stdout: true)
    status != 0
  end

  defp started_tree do
    dir = System.fetch_env!("FIO_FAKE_PROVIDER_DIR")
    pid_file = Path.join(dir, "claude.pid")
    child_file = Path.join(dir, "claude.child")
    File.rm(pid_file)
    File.rm(child_file)
    System.put_env("FIO_FAKE_PROVIDER_CHILD", "30")
    on_exit(fn -> System.delete_env("FIO_FAKE_PROVIDER_CHILD") end)
    {pid_file, child_file}
  end

  defp read_pid(file) do
    wait_until(fn -> File.exists?(file) and String.trim(File.read!(file)) != "" end)
    file |> File.read!() |> String.trim()
  end

  test "a status command and its children are killed when the caller is killed first" do
    {pid_file, child_file} = started_tree()
    caller = spawn(fn -> ProviderCheck.run("claude", ["auth", "status"], 60_000) end)
    os_pid = read_pid(pid_file)
    child = read_pid(child_file)
    Process.exit(caller, :kill)

    wait_until(fn -> gone?(os_pid) and gone?(child) end)
  end

  test "a status command that hangs is killed with its children at the timeout" do
    {pid_file, child_file} = started_tree()
    assert {:timeout, _} = ProviderCheck.run("claude", ["auth", "status"], 500)
    os_pid = read_pid(pid_file)
    child = read_pid(child_file)
    wait_until(fn -> gone?(os_pid) and gone?(child) end)
  end

  test "a status command that hangs is killed at the timeout" do
    System.put_env("FIO_FAKE_PROVIDER_SLEEP", "30")

    assert {:timeout, message} =
             ProviderCheck.run("claude", ["auth", "status"], 300)

    assert message =~ "did not answer"
    pid = Path.join(System.fetch_env!("FIO_FAKE_PROVIDER_DIR"), "claude.pid") |> File.read!()
    # kill -0 fails once the process is gone.
    assert {_, status} = System.cmd("kill", ["-0", String.trim(pid)], stderr_to_stdout: true)
    assert status != 0
  end

  test "runner callers cannot call it" do
    assert %{"error" => %{"code" => "forbidden"}} =
             payload!(call_tool("system_doctor", %{}, access: :runner))
  end

  defmodule PassingCheck do
    def check, do: {:pass, "logged in"}
  end

  defmodule FailingCheck do
    def check, do: {:fail, "logged out"}
  end

  # The screen tests stub the checks, so the async load does not wait on
  # provider commands (which run past render_async's timeout on a loaded
  # runner). The checks themselves are tested above.
  defp stub_checks!(claude, codex) do
    original = Application.get_env(:fio, Fio.System)

    Application.put_env(:fio, Fio.System,
      provider_checks: %{"claude" => claude, "codex" => codex}
    )

    on_exit(fn -> Application.put_env(:fio, Fio.System, original) end)
  end

  test "a check that starts failing or recovers is an Activity event, once" do
    stub_checks!(PassingCheck, FailingCheck)

    system_events = fn ->
      Enum.filter(Fio.Repo.all(Fio.Activity.Event), &(&1.facility == "system"))
    end

    Fio.System.doctor()
    Fio.System.doctor()
    assert [%{kind: "check_failing", subject: "backend:codex"}] = system_events.()

    stub_checks!(PassingCheck, PassingCheck)
    Fio.System.doctor()
    Fio.System.doctor()

    assert [%{kind: "check_failing"}, %{kind: "check_recovered", subject: "backend:codex"}] =
             system_events.()
  end

  test "the activity page shows a failing check in an alert" do
    stub_checks!(PassingCheck, FailingCheck)

    conn = FioWeb.ConnCase.local_conn()
    {:ok, view, _html} = live(conn, "/activity")
    assert render_async(view) =~ "Health check failing"
    assert has_element?(view, "#doctor-failing")
    assert has_element?(view, "#doctor-backend\\:codex")
  end

  test "the activity page shows no alert when everything passes" do
    stub_checks!(PassingCheck, PassingCheck)
    {:ok, view, _html} = live(FioWeb.ConnCase.local_conn(), "/activity")
    render_async(view)
    # The check ran and passed, so the missing alert is not an unfinished load.
    assert {_, {:ok, %{"status" => "pass"}}} = :persistent_term.get({Fio.System, :doctor})
    refute has_element?(view, "#doctor-failing")
  end
end
