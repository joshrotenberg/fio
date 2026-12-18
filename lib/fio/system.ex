defmodule Fio.System do
  @moduledoc """
  The System facility: settings, health, usage and spend, self-update and
  restart. See "System" in `docs/fio2/design.md`. Package B ships
  `system_doctor` with one kind of check: each available agent backend's
  command line tool is installed and logged in. A logged-out provider is
  loud: the check fails, the overall status fails, and the smoke page shows
  it in red.
  """

  use Fio.Facility,
    name: "system",
    description: "Settings, health check, usage and spend, self-update and restart.",
    errors: []

  @check %{
    "type" => "object",
    "properties" => %{
      "name" => %{"type" => "string"},
      "status" => %{"type" => "string", "enum" => ["pass", "fail", "unknown"]},
      "message" => %{"type" => "string"}
    },
    "required" => ["name", "status", "message"]
  }

  tool(:doctor,
    description:
      "Health check. status is fail when any check fails. One check per agent backend " <>
        "this node has (backend:<name>): its command line tool is installed and logged in. " <>
        "A backend without a check is unknown. backends lists what agents can run on.",
    access: [:admin, :scoped],
    annotations: %{"readOnlyHint" => true},
    output: %{
      "type" => "object",
      "properties" => %{
        "status" => %{"type" => "string", "enum" => ["pass", "fail"]},
        "backends" => %{"type" => "array", "items" => %{"type" => "string"}},
        "checks" => %{"type" => "array", "items" => @check}
      },
      "required" => ["status", "backends", "checks"]
    }
  )

  @doc "Runs every check and reports them as plain data."
  @spec doctor(map()) :: Fio.Facility.result()
  def doctor(_args \\ %{}) do
    backends = Fio.Agents.backends()
    checks = Map.new(Application.get_env(:fio, __MODULE__, [])[:provider_checks] || %{})

    results =
      backends
      |> Task.async_stream(&backend_check(&1, checks[&1]),
        timeout: 15_000,
        on_timeout: :kill_task
      )
      |> Enum.zip(backends)
      |> Enum.map(fn
        {{:ok, check}, _} ->
          check

        {{:exit, _}, name} ->
          %{"name" => "backend:#{name}", "status" => "fail", "message" => "check timed out"}
      end)

    results =
      if backends == [],
        do: [
          %{
            "name" => "backends",
            "status" => "fail",
            "message" => "no agent backend is installed"
          }
        ],
        else: results

    status = if Enum.any?(results, &(&1["status"] == "fail")), do: "fail", else: "pass"
    {:ok, %{"status" => status, "backends" => backends, "checks" => results}}
  end

  defp backend_check(name, nil),
    do: %{
      "name" => "backend:#{name}",
      "status" => "unknown",
      "message" => "no check for this backend"
    }

  defp backend_check(name, module) do
    {status, message} = module.check()
    %{"name" => "backend:#{name}", "status" => Atom.to_string(status), "message" => message}
  rescue
    e ->
      %{
        "name" => "backend:#{name}",
        "status" => "fail",
        "message" => "check raised: #{Exception.message(e)}"
      }
  end
end
