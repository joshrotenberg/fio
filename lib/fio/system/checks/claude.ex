defmodule Fio.System.Checks.Claude do
  @moduledoc "Claude Code is installed and logged in: `claude auth status` reports `loggedIn`."
  @behaviour Fio.System.ProviderCheck

  alias Fio.System.ProviderCheck

  @impl true
  def check do
    case ProviderCheck.run("claude", ["auth", "status", "--json"]) do
      {:ok, out, 0} ->
        case Jason.decode(out) do
          {:ok, %{"loggedIn" => true} = s} ->
            {:pass, "logged in (#{s["authMethod"] || "unknown method"})"}

          {:ok, %{"loggedIn" => false}} ->
            {:fail, "claude is logged out: run `claude auth login`"}

          _ ->
            {:fail, "claude auth status gave an answer fio cannot read"}
        end

      {:ok, _out, status} ->
        {:fail, "claude auth status exited #{status}: run `claude auth login`"}

      {_, message} ->
        {:fail, message}
    end
  end
end
