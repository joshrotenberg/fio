defmodule Fio.MCP.Policy do
  @moduledoc """
  snodo authorization policy for discovery: `tools/list` shows a caller only
  the tools its access level may call. Calls are not refused here:
  `Fio.Facility.Call` refuses them with fio's `forbidden` error shape.
  """

  @behaviour Snodo.Authorization

  alias Fio.Facility.Call
  alias Snodo.Authorization.Component

  @impl true
  def authorize(:discovery, %Component{kind: :tool, name: name}, context, _opts) do
    caller = Call.caller(context)

    with {:ok, tool} <- Fio.MCP.tool(name),
         true <- Call.allowed?(tool, caller["access"]) do
      :ok
    else
      _ ->
        {:error,
         Snodo.Error.authorization(
           -32_003,
           "#{name} is not available with #{caller["access"]} access"
         )}
    end
  end

  def authorize(_phase, _component, _context, _opts), do: :ok
end
