defmodule Fio.Context.Brief do
  @moduledoc false
  # A brief: each layer's entries (node, then owner, then task), newest
  # first, until the byte cap; whatever does not fit is counted and the cut
  # announced. Computed on every call, never stored.

  @spec build([{String.t(), String.t() | nil}], pos_integer()) :: map()
  def build(layers, cap) do
    {sections, _used, cut} =
      Enum.reduce(layers, {[], 0, 0}, fn {scope, id}, {acc, used, cut} ->
        entries = Fio.Context.entries_in(scope, id, 200)
        {lines, used, cut} = fit(entries, used, cut, cap)
        section = if lines == [], do: [], else: [heading(scope, id) | lines]
        {acc ++ [section], used, cut}
      end)

    body = sections |> Enum.reject(&(&1 == [])) |> Enum.map_join("\n\n", &Enum.join(&1, "\n"))
    shown = sections |> List.flatten() |> Enum.count(&String.starts_with?(&1, "- "))

    text =
      if cut > 0,
        do:
          body <>
            "\n\n[#{cut} older entries did not fit and were left out; context_list has them.]",
        else: body

    %{"text" => String.trim(text), "entries" => shown, "cut" => cut}
  end

  defp fit(entries, used, cut, cap) do
    Enum.reduce(entries, {[], used, cut}, fn e, {lines, used, cut} ->
      line = "- [#{e.kind}] #{e.text} (#{e.id}, #{e.author})"

      if cut == 0 and used + byte_size(line) <= cap,
        do: {lines ++ [line], used + byte_size(line), cut},
        else: {lines, used, cut + 1}
    end)
  end

  defp heading("node", _), do: "## Node"
  defp heading("owner", name), do: "## Owner #{name}"
  defp heading("task", id), do: "## Task #{id}"
end
