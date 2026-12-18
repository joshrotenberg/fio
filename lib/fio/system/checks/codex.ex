defmodule Fio.System.Checks.Codex do
  @moduledoc "Codex is installed and logged in: `codex login status` exits 0."
  @behaviour Fio.System.ProviderCheck

  alias Fio.System.ProviderCheck

  @impl true
  def check do
    case ProviderCheck.run("codex", ["login", "status"]) do
      {:ok, out, 0} ->
        line = out |> String.split("\n", trim: true) |> Enum.find(&(&1 =~ ~r/logged in/i))
        {:pass, String.trim(line || "logged in")}

      {:ok, _out, status} ->
        {:fail, "codex is logged out (login status exited #{status}): run `codex login`"}

      {_, message} ->
        {:fail, message}
    end
  end
end
