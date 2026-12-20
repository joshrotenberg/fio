defmodule FioWeb.Sources.Tasks do
  @moduledoc "The screens' Tasks: `Fio.Tasks` with an admin caller, read only."

  @caller %{"access" => "admin", "principal" => ""}

  @doc "Subscribes to `{:tasks, change}` messages."
  def subscribe, do: Fio.Tasks.subscribe()

  @doc "`tasks_list`."
  def list(args), do: Fio.Tasks.list(args, @caller)
end
