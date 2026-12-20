defmodule Fio.Tasks.Report do
  @moduledoc """
  `task_update`: the name gen_agent_server's task prompt tells a worker to
  report with. The same tool as `tasks_update`, served under that name so a
  worker that follows the prompt reaches fio's Tasks facility. It is its own
  facility only because tool names are `<facility>_<verb>`.
  """

  use Fio.Facility,
    name: "task",
    description: "Alias of tasks_update under the name a task's prompt gives its worker.",
    errors: [:not_found, :conflict, :closed, :invalid_options, :unavailable]

  tool(:update,
    description:
      "Same as tasks_update: the worker's report on its own task, with the report_key " <>
        "from the task's prompt.",
    access: [:admin, :scoped, :runner],
    input: Fio.Tasks.report_input(),
    output: Fio.Tasks.report_output()
  )

  @doc "Records a worker's report: `Fio.Tasks.update/2`."
  @spec update(map(), Fio.Facility.caller()) :: Fio.Facility.result()
  def update(args, caller), do: Fio.Tasks.update(args, caller)
end
