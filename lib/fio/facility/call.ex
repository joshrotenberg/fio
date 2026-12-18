defmodule Fio.Facility.Call do
  @moduledoc """
  The one place a tool call is checked, run and shaped.

  Every MCP tool call goes through `run/3`:

    1. The caller's access level must be one the tool lists (the MCP policy
       also hides the tool from callers who may not use it).
    2. The facility function runs with plain data.
    3. Its return is shaped. Success is `{"ok": true, ...}` as structured
       content, after the payload is checked against the declared output
       schema. Failure is `{"ok": false, "error": {"code", "message"}}` as an
       `isError` result whose text is that JSON (MCP checks no schema on
       errors and snodo sends no structured content with them), with `code`
       checked against the facility's declared list.
    4. A `[:fio, :tool, :call]` telemetry event is emitted.
  """

  require Logger

  alias Fio.Facility.Tool
  alias Snodo.Result
  alias Snodo.Schema.Validator.Basic, as: Validator

  @doc "True when `access` (an atom or its string) may call `tool`."
  @spec allowed?(Tool.t(), term()) :: boolean()
  def allowed?(%Tool{access: levels}, access) when is_atom(access), do: access in levels

  def allowed?(%Tool{access: levels}, access) when is_binary(access),
    do: Enum.any?(levels, &(Atom.to_string(&1) == access))

  def allowed?(_tool, _access), do: false

  @doc "The caller as plain data, from the transport's auth assign."
  @spec caller(map() | nil) :: Fio.Facility.caller()
  def caller(%{auth: %{access: access} = auth}) when is_atom(access),
    do: %{"access" => Atom.to_string(access), "principal" => to_string(auth[:principal])}

  def caller(_ctx), do: %{"access" => "none", "principal" => ""}

  @doc false
  @spec run(Tool.t(), map(), map()) :: {:ok, Result.t()}
  def run(%Tool{} = tool, args, ctx) do
    caller = caller(ctx)
    start = System.monotonic_time()

    outcome =
      if allowed?(tool, caller["access"]),
        do: invoke(tool, args, caller),
        else:
          {:error, "forbidden", "#{tool.name} is not available with #{caller["access"]} access"}

    {result, ok?, code} = shape(tool, outcome)

    :telemetry.execute(
      [:fio, :tool, :call],
      %{duration: System.monotonic_time() - start},
      %{tool: tool.name, facility: tool.facility, access: caller["access"], ok: ok?, code: code}
    )

    {:ok, result}
  end

  @doc """
  Runs a facility function as a tool call would and returns the shaped
  payload as plain data, without MCP. Useful in tests and for in-process
  callers that want the exact wire shape.
  """
  @spec payload(Tool.t(), map(), Fio.Facility.caller()) :: map()
  def payload(%Tool{} = tool, args, caller) do
    outcome =
      if allowed?(tool, caller["access"]),
        do: invoke(tool, args, caller),
        else:
          {:error, "forbidden", "#{tool.name} is not available with #{caller["access"]} access"}

    case normalize(tool, outcome) do
      {:ok, map} -> map
      {:error, code, message} -> error_payload(code, message)
    end
  end

  defp invoke(%Tool{module: module, fun: fun, arity: 1}, args, _caller),
    do: safely(module, fun, [args])

  defp invoke(%Tool{module: module, fun: fun, arity: 2}, args, caller),
    do: safely(module, fun, [args, caller])

  defp safely(module, fun, argv) do
    apply(module, fun, argv)
  rescue
    e ->
      Logger.error(
        "tool function #{inspect(module)}.#{fun} raised: " <>
          Exception.format(:error, e, __STACKTRACE__)
      )

      {:error, "internal", "the tool failed: #{Exception.message(e)}"}
  end

  defp shape(tool, outcome) do
    case normalize(tool, outcome) do
      {:ok, map} ->
        {Result.structured(map), true, nil}

      {:error, code, message} ->
        {Result.error(Jason.encode!(error_payload(code, message))), false, code}
    end
  end

  # Returns {:ok, json_map_with_ok} | {:error, code, message}.
  defp normalize(tool, {:ok, payload}) when is_map(payload) do
    case to_json(payload) do
      {:ok, map} ->
        map = Map.put(map, "ok", true)

        case Validator.validate(map, Tool.advertised_output(tool)) do
          :ok ->
            {:ok, map}

          {:error, reason} ->
            Logger.error("tool #{tool.name} broke its output schema: #{inspect(reason)}")

            {:error, "internal",
             "the tool returned a payload that does not match its output schema"}
        end

      :error ->
        Logger.error("tool #{tool.name} returned a payload that is not JSON: #{inspect(payload)}")
        {:error, "internal", "the tool returned a payload that is not plain data"}
    end
  end

  defp normalize(tool, {:error, code, message})
       when (is_atom(code) or is_binary(code)) and is_binary(message) do
    code = to_string(code)

    if code in tool.module.__fio_facility__().errors do
      {:error, code, message}
    else
      Logger.error("tool #{tool.name} returned undeclared error code #{inspect(code)}")
      {:error, "internal", "undeclared error #{code}: #{message}"}
    end
  end

  defp normalize(tool, other) do
    Logger.error("tool #{tool.name} returned an invalid result: #{inspect(other)}")
    {:error, "internal", "the tool returned an invalid result"}
  end

  defp error_payload(code, message),
    do: %{"ok" => false, "error" => %{"code" => code, "message" => message}}

  defp to_json(payload) do
    case Jason.encode(payload) do
      {:ok, json} -> {:ok, Jason.decode!(json)}
      {:error, _} -> :error
    end
  end
end
