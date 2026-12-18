defmodule Mix.Tasks.Fio.Tools do
  @shortdoc "Writes the tool reference docs/fio2/tools.md from the declarations"
  @moduledoc """
  Writes `docs/fio2/tools.md` from the tool declarations of the facilities in
  `config :fio, :facilities`.

      mix fio.tools           # write the file
      mix fio.tools --check   # exit non-zero if the file is out of date
  """

  use Mix.Task

  @path "docs/fio2/tools.md"

  @impl true
  def run(args) do
    {opts, _, _} = OptionParser.parse(args, strict: [check: :boolean])
    Mix.Task.run("compile")
    Mix.Task.run("loadconfig")

    rendered = Fio.ToolReference.render(Fio.Facilities.all())

    if opts[:check] do
      case File.read(@path) do
        {:ok, ^rendered} ->
          Mix.shell().info("#{@path} is up to date")

        _ ->
          Mix.raise("#{@path} is out of date: run `mix fio.tools` and commit the result")
      end
    else
      File.write!(@path, rendered)
      Mix.shell().info("wrote #{@path}")
    end
  end
end
