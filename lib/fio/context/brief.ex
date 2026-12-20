defmodule Fio.Context.Brief do
  @moduledoc false
  # A brief: each layer's entries (node, then owner, then task), newest
  # first, until the byte cap; whatever does not fit is counted and the cut
  # announced. Computed on every call, never stored.
  #
  # Headings are level 3, below the "## What is known" and "## The task"
  # around a brief in a task's prompt, and each entry's text is quoted, so
  # an entry cannot open a section of its own.

  @per_layer 200
  # Room kept for the cut notice, so the brief with it stays within the cap.
  @notice_room 100

  @spec build([{String.t(), String.t() | nil}], pos_integer()) :: map()
  def build(layers, cap) do
    room = max(cap - @notice_room, 0)

    # Entries past the per-layer read are counted as cut, without stopping
    # the next layer.
    {sections, _used, cut, beyond} =
      Enum.reduce(layers, {[], 0, 0, 0}, fn {scope, id}, {acc, used, cut, beyond} ->
        entries = Fio.Context.entries_in(scope, id, @per_layer)
        more = max(Fio.Context.count_in(scope, id) - length(entries), 0)
        {section, used, cut} = fit(heading(scope, id), entries, used, cut, room)
        {acc ++ [section], used, cut, beyond + more}
      end)

    cut = cut + beyond

    shown = sections |> Enum.map(&max(length(&1) - 1, 0)) |> Enum.sum()

    body =
      sections
      |> Enum.reject(&(&1 == []))
      |> Enum.map_join("\n\n", &Enum.join(&1, "\n"))

    text =
      if cut > 0,
        do:
          body <>
            "\n\n[#{cut} older entries did not fit and were left out; context_list has them.]",
        else: body

    %{"text" => String.trim(text), "entries" => shown, "cut" => cut}
  end

  # The heading counts once the layer shows an entry; after the first entry
  # that does not fit, the rest are cut too (newest first).
  defp fit(heading, entries, used, cut, room) do
    Enum.reduce(entries, {[], used, cut}, fn e, {lines, used, cut} ->
      item = item(e)
      extra = if lines == [], do: byte_size(heading) + 2, else: 0
      cost = byte_size(item) + 1 + extra

      cond do
        cut == 0 and used + cost <= room and lines == [] -> {[heading, item], used + cost, cut}
        cut == 0 and used + cost <= room -> {lines ++ [item], used + cost, cut}
        true -> {lines, used, cut + 1}
      end
    end)
  end

  defp item(e) do
    quoted =
      e.text
      |> String.trim()
      |> String.split("\n")
      |> Enum.map_join("\n", &("  > " <> &1))

    "- [#{e.kind}] #{e.id}, #{e.author}:\n" <> quoted
  end

  defp heading("node", _), do: "### Node"
  defp heading("owner", name), do: "### Owner #{name}"
  defp heading("task", id), do: "### Task #{id}"
end
