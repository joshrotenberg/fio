defmodule Fio.Context.Mirror.File do
  @moduledoc """
  An entry as a Markdown file in a context repository, in the layout of
  joshrotenberg/context `standards/context-repo`, and the index rows that
  list such files.
  """

  alias Fio.Context.Entry

  @doc "The path for a new entry's file, relative to the repository root."
  @spec new_path(Entry.t(), String.t(), (String.t() -> boolean())) :: String.t()
  def new_path(%Entry{} = e, node_topic, taken?) do
    slug = slug(title(e.text))

    base =
      if e.kind == "decision",
        do: "decisions/#{Date.to_iso8601(DateTime.to_date(e.inserted_at))}-#{slug}",
        else: "notes/#{topic(e, node_topic)}/#{slug}"

    Stream.iterate(1, &(&1 + 1))
    |> Stream.map(fn
      1 -> base <> ".md"
      n -> "#{base}-#{n}.md"
    end)
    |> Enum.find(&(not taken?.(&1)))
  end

  @doc "The section an entry's file belongs to."
  @spec section(Entry.t()) :: String.t()
  def section(%Entry{kind: "decision"}), do: "decisions"
  def section(%Entry{}), do: "notes"

  @doc "The status a new file gets."
  @spec initial_status(Entry.t()) :: String.t()
  def initial_status(%Entry{kind: "decision"}), do: "proposed"
  def initial_status(%Entry{}), do: "note"

  @doc "The title: the text's first line, without heading marks."
  @spec title(String.t()) :: String.t()
  def title(text) do
    text
    |> String.split("\n")
    |> Enum.map(&(&1 |> String.trim() |> String.trim_leading("#") |> String.trim()))
    |> Enum.find("Untitled", &(&1 != ""))
    |> String.slice(0, 100)
  end

  @doc "Whether an existing file can take a rewrite: a decision needs its Decision section."
  @spec format_ok?(String.t() | nil, Entry.t()) :: boolean()
  def format_ok?(nil, _e), do: true

  def format_ok?(existing, %Entry{kind: "decision"}) do
    {_front, body} = split_front_raw(existing)
    decision_bounds(body) != nil
  end

  def format_ok?(_existing, _e), do: true

  @doc """
  The file for an entry with `status`. A decision follows the repository's
  decisions format (Context, Decision, Consequences); rewriting an existing
  decision file replaces only its title, front matter and Decision section,
  so edits to its other sections stay.
  """
  @spec render(Entry.t(), String.t(), String.t() | nil) :: String.t()
  def render(e, status, existing \\ nil)

  def render(%Entry{kind: "decision"} = e, status, existing) when is_binary(existing) do
    {front, body} = split_front_raw(existing)

    case decision_bounds(body) do
      {before, _old, tail} ->
        before = Regex.replace(~r/\A\s*# .*\n/, before, "# #{title(e.text)}\n", global: false)

        kept_front(front, e, status) <>
          before <> "## Decision\n\n#{String.trim(e.text)}\n" <> tail

      nil ->
        render(e, status, nil)
    end
  end

  def render(%Entry{} = e, status, existing) when is_binary(existing) do
    {front, _body} = split_front_raw(existing)
    kept_front(front, e, status) <> "# #{title(e.text)}\n\n#{String.trim(e.text)}\n"
  end

  def render(%Entry{kind: "decision"} = e, status, nil) do
    front(e, status) <>
      "# #{title(e.text)}\n\n## Context\n\n#{provenance(e)}\n\n## Decision\n\n#{String.trim(e.text)}\n\n## Consequences\n\nNot yet recorded.\n"
  end

  def render(%Entry{} = e, status, nil) do
    front(e, status) <> "# #{title(e.text)}\n\n#{String.trim(e.text)}\n"
  end

  # The file's own front matter, with fio's title and date; every other
  # key (status included) stays as the repository has it.
  defp kept_front(nil, e, status), do: front(e, status)

  defp kept_front(raw, e, _status) do
    lines =
      raw
      |> String.split("\n")
      |> Enum.map(fn
        "title:" <> _ -> "title: #{quote_yaml(title(e.text))}"
        "updated:" <> _ -> "updated: #{today()}"
        line -> line
      end)

    "---\n" <> Enum.join(lines, "\n") <> "\n---\n"
  end

  defp front(e, status) do
    scope = if e.scope == "owner", do: "scope: project:#{e.scope_id}\n", else: ""

    "---\ntitle: #{quote_yaml(title(e.text))}\nstatus: #{status}\nupdated: #{today()}\n#{scope}---\n"
  end

  defp provenance(%Entry{scope: "owner"} = e),
    do:
      "Proposed from fio by #{e.author}, in the scope of owner `#{e.scope_id}` (project:#{e.scope_id}). Source: Context entry `#{e.id}`."

  defp provenance(e),
    do:
      "Proposed from fio by #{e.author}, at node scope (global). Source: Context entry `#{e.id}`."

  @doc "A file's front matter status and the entry text it holds."
  @spec parse(String.t(), String.t()) :: %{status: String.t() | nil, text: String.t()}
  def parse(content, kind) do
    {front, body} = split_front(content)
    %{status: front["status"], text: body_text(body, kind)}
  end

  @doc "A short hash of a text, to compare what was written with what is there."
  @spec hash(String.t()) :: String.t()
  def hash(text),
    do:
      :crypto.hash(:sha256, String.trim(text))
      |> Base.encode16(case: :lower)
      |> binary_part(0, 16)

  @doc """
  The section index with a row for `path` (relative to the repository), and
  the row's title kept current. Returns the index unchanged when nothing
  needs to change.
  """
  @spec index(String.t() | nil, Entry.t(), String.t(), String.t()) :: String.t()
  def index(readme, %Entry{} = e, path, status) do
    readme = readme || new_index(section(e))
    link = Path.relative_to(path, section(e))
    title = title(e.text)

    if String.contains?(readme, "](#{link})"),
      do: retitle(readme, link, title),
      else: readme |> add_row(row(e, title, link, status)) |> touch()
  end

  @doc """
  The path of a file fio already wrote for `entry_id`, from its Context
  section (decisions) or its index row (notes), given the decision file
  names and the notes index.
  """
  @spec find(String.t(), String.t(), [{String.t(), String.t()}], String.t() | nil) ::
          String.t() | nil
  def find("decision", entry_id, decision_files, _notes_index) do
    Enum.find_value(decision_files, fn {path, content} ->
      String.contains?(content, "Context entry `#{entry_id}`") && path
    end)
  end

  def find(_kind, entry_id, _decision_files, notes_index) when is_binary(notes_index) do
    case Regex.run(~r/\]\(([^)]+)\) \| fio, entry #{Regex.escape(entry_id)} \|/, notes_index) do
      [_, link] -> "notes/" <> link
      nil -> nil
    end
  end

  def find(_kind, _entry_id, _files, _index), do: nil

  @doc "Whether the index lists `path`."
  @spec indexed?(String.t() | nil, String.t()) :: boolean()
  def indexed?(nil, _path), do: false

  def indexed?(readme, path),
    do: String.contains?(readme, "](#{path |> Path.split() |> tl() |> Path.join()})")

  # ------------------------------------------------------------ helpers

  defp topic(%Entry{scope: "owner", scope_id: owner}, _), do: slug(owner)
  defp topic(_e, node_topic), do: node_topic

  defp slug(text) do
    text
    |> String.downcase()
    |> String.replace(~r/[^a-z0-9]+/, "-")
    |> String.trim("-")
    |> cut_slug()
    |> case do
      "" -> "entry"
      s -> s
    end
  end

  # At most 60 characters, cut at a word boundary.
  defp cut_slug(s) when byte_size(s) <= 60, do: s

  defp cut_slug(s) do
    head = String.slice(s, 0, 61)

    case :binary.matches(head, "-") |> List.last() do
      {i, _} when i > 0 -> binary_part(head, 0, i)
      _ -> String.slice(s, 0, 60)
    end
    |> String.trim("-")
  end

  defp quote_yaml(s), do: ~s("#{String.replace(s, ~r/(["\\])/, "\\\\\\1")}")

  defp unquote_yaml(v) do
    v = String.trim(v)

    if String.starts_with?(v, "\"") and String.ends_with?(v, "\"") and byte_size(v) >= 2,
      do: v |> binary_part(1, byte_size(v) - 2) |> String.replace(~r/\\(.)/, "\\1"),
      else: v
  end

  defp today, do: Date.to_iso8601(Date.utc_today())

  defp decision_bounds(body) do
    case Regex.run(~r/^## Decision[ \t]*\n/m, body, return: :index) do
      [{start, len}] ->
        before = binary_part(body, 0, start)
        rest = binary_part(body, start + len, byte_size(body) - start - len)

        case Regex.scan(~r/^## Consequences[ \t]*$/m, rest, return: :index) |> List.last() do
          [{c, _}] ->
            {before, binary_part(rest, 0, c), "\n" <> binary_part(rest, c, byte_size(rest) - c)}

          nil ->
            {before, rest, ""}
        end

      nil ->
        nil
    end
  end

  defp split_front_raw("---\n" <> rest) do
    case String.split(rest, "\n---\n", parts: 2) do
      [front, body] -> {front, body}
      [_] -> {nil, rest}
    end
  end

  defp split_front_raw(content), do: {nil, content}

  defp split_front("---\n" <> rest) do
    case String.split(rest, "\n---\n", parts: 2) do
      [front, body] -> {parse_front(front), body}
      [_] -> {%{}, rest}
    end
  end

  defp split_front(content), do: {%{}, content}

  # Top-level keys only (a nested `status:` is not the file's status); the
  # first occurrence of a key wins.
  defp parse_front(front) do
    pairs =
      front
      |> String.split("\n")
      |> Enum.reject(&String.match?(&1, ~r/^[ \t]/))
      |> Enum.flat_map(&front_pair/1)

    map = pairs |> Enum.reverse() |> Map.new()

    # Two top-level statuses: neither counts, and the file is not written.
    if Enum.count(pairs, fn {k, _} -> k == "status" end) > 1,
      do: Map.put(map, "status", "ambiguous (duplicate status keys)"),
      else: map
  end

  defp front_pair(line) do
    case String.split(line, ":", parts: 2) do
      [k, v] -> [{k |> String.trim() |> String.trim("\"") |> String.trim("'"), unquote_yaml(v)}]
      _ -> []
    end
  end

  # A decision's text is its Decision section; a note's, the body after its
  # heading.
  # A decision's text is everything between its first "## Decision" heading
  # and its last "## Consequences" heading (the format's last section), so a
  # "## " line inside the text does not cut it.
  defp body_text(body, "decision") do
    case decision_bounds(body) do
      {_before, text, _tail} -> String.trim(text)
      nil -> without_heading(body)
    end
  end

  defp body_text(body, _kind), do: without_heading(body)

  defp without_heading(body) do
    body
    |> String.trim_leading()
    |> String.split("\n", parts: 2)
    |> case do
      ["# " <> _, rest] -> String.trim(rest)
      _ -> String.trim(body)
    end
  end

  defp row(%Entry{kind: "decision"} = e, title, link, status) do
    scope = if e.scope == "owner", do: "project:#{e.scope_id}", else: "global"
    date = Date.to_iso8601(DateTime.to_date(e.inserted_at))
    "| #{date} | [#{cell(title)}](#{link}) | #{scope} | #{status} |"
  end

  defp row(%Entry{} = e, title, link, _status) do
    "| #{link |> Path.split() |> hd()} | [#{cell(title)}](#{link}) | fio, entry #{e.id} |"
  end

  defp cell(s), do: s |> String.replace("|", "\\|") |> String.replace(["[", "]"], "")

  # After the last line of the last table, or a new table at the end.
  defp add_row(readme, row) do
    lines = String.split(String.trim_trailing(readme), "\n")

    case lines |> Enum.with_index() |> Enum.filter(fn {l, _} -> table?(l) end) |> List.last() do
      nil ->
        Enum.join(lines, "\n") <> "\n\n" <> header_for(row) <> "\n" <> row <> "\n"

      {_, i} ->
        {before, rest} = Enum.split(lines, i + 1)
        Enum.join(before ++ [row] ++ rest, "\n") <> "\n"
    end
  end

  defp table?(line), do: String.starts_with?(String.trim_leading(line), "|")

  defp header_for(row) do
    if length(String.split(row, " | ")) == 4,
      do: "| Date | Decision | Scope | Status |\n|---|---|---|---|",
      else: "| Topic | Note | Source |\n|---|---|---|"
  end

  defp retitle(readme, link, title) do
    Regex.replace(~r/\[[^\]]*\]\(#{Regex.escape(link)}\)/, readme, "[#{cell(title)}](#{link})")
  end

  defp touch(readme),
    do:
      Regex.replace(~r/^updated: \d{4}-\d{2}-\d{2}$/m, readme, "updated: #{today()}",
        global: false
      )

  defp new_index("decisions"),
    do:
      "---\ntitle: Decisions\nstatus: note\nupdated: #{today()}\n---\n# Decisions\n\n| Date | Decision | Scope | Status |\n|---|---|---|---|\n"

  defp new_index("notes"),
    do:
      "---\ntitle: Notes\nstatus: note\nupdated: #{today()}\n---\n# Notes\n\n| Topic | Note | Source |\n|---|---|---|\n"
end
