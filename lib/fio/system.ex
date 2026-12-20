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
      # Not linked: a check that exits or throws fails that check, and does not
      # take the caller (a tool call, a screen, Policy's routing) down with it.
      |> then(
        &Task.Supervisor.async_stream_nolink(
          Fio.TaskSupervisor,
          &1,
          fn name -> backend_check(name, checks[name]) end,
          timeout: 15_000,
          on_timeout: :kill_task
        )
      )
      |> Enum.zip(backends)
      |> Enum.map(fn
        {{:ok, check}, _} ->
          check

        {{:exit, :timeout}, name} ->
          %{"name" => "backend:#{name}", "status" => "fail", "message" => "check timed out"}

        {{:exit, _}, name} ->
          %{"name" => "backend:#{name}", "status" => "fail", "message" => "check crashed"}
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
    transitions(results)
    {:ok, %{"status" => status, "backends" => backends, "checks" => results}}
  end

  @doc """
  The last doctor result if it is younger than `max_age` milliseconds, else a
  fresh one. For screens, so open tabs share one run instead of each running
  provider commands.
  """
  @spec cached(non_neg_integer()) :: Fio.Facility.result()
  def cached(max_age \\ 60_000) do
    now = Elixir.System.monotonic_time(:millisecond)

    case :persistent_term.get({__MODULE__, :doctor}, nil) do
      {at, result} when now - at < max_age ->
        result

      _ ->
        result = doctor()
        :persistent_term.put({__MODULE__, :doctor}, {now, result})
        result
    end
  end

  # A check that starts failing, or recovers, is an Activity event. Unchanged
  # results are not, so a screen re-running the doctor adds no noise.
  defp transitions(results) do
    last = :persistent_term.get({__MODULE__, :last_status}, %{})

    for %{"name" => name, "status" => status} = check <- results,
        event = transition(last[name], status) do
      Fio.Activity.append(%{
        "facility" => "system",
        "kind" => event,
        "subject" => name,
        "summary" =>
          if(event == "check_failing",
            do: "check #{name} is failing: #{check["message"]}",
            else: "check #{name} passes again"
          )
      })
    end

    :persistent_term.put(
      {__MODULE__, :last_status},
      Map.merge(last, Map.new(results, &{&1["name"], &1["status"]}))
    )
  end

  defp transition(prev, "fail") when prev != "fail", do: "check_failing"
  defp transition("fail", "pass"), do: "check_recovered"
  defp transition(_prev, _status), do: nil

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
