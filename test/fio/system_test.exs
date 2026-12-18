defmodule Fio.SystemTest do
  use Fio.MCPCase

  import Phoenix.ConnTest, only: [build_conn: 0, get: 2]
  import Phoenix.LiveViewTest

  @endpoint FioWeb.Endpoint

  setup do
    Fio.FakeProviders.reset()
    on_exit(fn -> System.delete_env("FIO_FAKE_PROVIDER_EXIT") end)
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

    assert %{"status" => "pass", "message" => "logged in (fake)"} =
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

  test "runner callers cannot call it" do
    assert %{"error" => %{"code" => "forbidden"}} =
             payload!(call_tool("system_doctor", %{}, access: :runner))
  end

  test "the smoke page shows a failing check in an alert" do
    logged_in!()
    Fio.FakeProviders.reply("codex", "")
    System.put_env("FIO_FAKE_PROVIDER_EXIT", "1")

    conn = build_conn()
    {:ok, view, _html} = live(conn, "/")
    assert render_async(view) =~ "Health check failing"
    assert has_element?(view, "#doctor-failing")
    assert has_element?(view, "#doctor-backend\\:codex")
  end

  test "the smoke page shows no alert when everything passes" do
    logged_in!()
    {:ok, view, _html} = live(build_conn(), "/")
    render_async(view)
    refute has_element?(view, "#doctor-failing")
  end
end
