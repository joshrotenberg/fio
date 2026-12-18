defmodule FioWeb.ComponentsTest do
  use ExUnit.Case, async: true

  import Phoenix.Component
  import Phoenix.LiveViewTest
  import FioWeb.Components

  defp doc(html), do: LazyHTML.from_fragment(html)
  defp count(html, selector), do: html |> doc() |> LazyHTML.query(selector) |> Enum.count()

  defp text(html, selector) do
    html |> doc() |> LazyHTML.query(selector) |> LazyHTML.text() |> String.trim()
  end

  describe "status vocabulary" do
    test "every status has a word and a tone from the palette" do
      for status <- statuses() do
        assert is_binary(status_label(status))
        assert status_tone(status) in [:warning, :error, :info, :success, nil]
      end
    end

    test "only needs-you statuses are warning" do
      warning = Enum.filter(statuses(), &(status_tone(&1) == :warning))
      assert Enum.sort(warning) == ~w(needs_answer needs_approval needs_input)
    end

    test "atoms and strings read the same; unknown statuses are humanized and ambient" do
      assert status_label(:ready_for_review) == "Ready for review"
      assert status_label("ready_for_review") == "Ready for review"
      assert status_label("on_fire") == "On fire"
      assert status_tone("on_fire") == nil
    end

    test "status_dot carries the word for screen readers and the tone as a class" do
      html = render_component(&status_dot/1, status: "needs_input")
      assert text(html, ".sr-only") == "Needs you"
      assert count(html, "span.border-warning[data-status=needs_input]") == 1

      html = render_component(&status_dot/1, status: "paused")
      assert count(html, "span.border-base-content\\/30") == 1
    end

    test "status_text colours by tone and mutes ambient states" do
      assert render_component(&status_text/1, status: "working") =~ "text-info"
      assert render_component(&status_text/1, status: "scheduled") =~ "text-base-content/60"
    end
  end

  describe "chips" do
    test "provider chip shows the name it is given and styles every backend alike" do
      for name <- ["claude", "Codex", "some-local-model"] do
        html = render_component(&provider_chip/1, provider: name)
        assert text(html, "[data-provider='#{name}']") == name
        assert html =~ "badge-outline"
      end
    end

    test "kind chip shows the kind in mono" do
      html = render_component(&kind_chip/1, kind: "owner")
      assert text(html, "[data-kind=owner]") == "owner"
      assert html =~ "font-mono"
    end
  end

  describe "time_stamp" do
    @now ~U[2026-12-18 14:40:00Z]

    test "relative text" do
      assert time_text(~U[2026-12-18 14:39:30Z], @now, :relative) == "just now"
      assert time_text(~U[2026-12-18 14:36:00Z], @now, :relative) == "4 min ago"
      assert time_text(~U[2026-12-18 11:40:00Z], @now, :relative) == "3 h ago"
      assert time_text(~U[2026-12-16 14:40:00Z], @now, :relative) == "2 d ago"
      assert time_text(nil, @now, :relative) == "?"
    end

    test "renders a <time> with the ISO value and the absolute time on hover" do
      html = render_component(&time_stamp/1, at: "2026-12-18T14:36:00Z", now: @now)
      assert text(html, "time[datetime='2026-12-18T14:36:00Z']") == "4 min ago"
      assert html =~ ~s(title="2026-12-18 14:36 UTC")
      refute html =~ "phx-hook"
    end

    test "a DateTime in another zone is shown in UTC" do
      at = %DateTime{
        year: 2026,
        month: 12,
        day: 18,
        hour: 6,
        minute: 36,
        second: 0,
        microsecond: {0, 0},
        time_zone: "America/Los_Angeles",
        zone_abbr: "PST",
        utc_offset: -28_800,
        std_offset: 0
      }

      html = render_component(&time_stamp/1, at: at, format: :clock)
      assert text(html, "time") == "2:36 PM UTC"
      assert html =~ ~s(datetime="2026-12-18T14:36:00Z")
    end

    test "clock format with an id gets the LocalTime hook; without one it stays UTC" do
      html =
        render_component(&time_stamp/1, at: ~U[2026-12-18 14:36:00Z], format: :clock, id: "t1")

      assert count(html, "time#t1[phx-hook=LocalTime]") == 1
      assert text(html, "time") == "2:36 PM UTC"

      refute render_component(&time_stamp/1, at: ~U[2026-12-18 14:36:00Z], format: :clock) =~
               "phx-hook"
    end
  end

  test "list_row renders its slots and leaves out empty ones" do
    assigns = %{}

    html =
      rendered_to_string(~H"""
      <.list_row id="row-1">
        <:lead><.status_dot status="working" /></:lead>
        <:title>Unattended worker pools</:title>
        <:trailing><.provider_chip provider="claude" /></:trailing>
        <:meta><.status_text status="working" /> · interval 76</:meta>
      </.list_row>
      """)

    assert text(html, "#row-1 .font-medium.flex-1") == "Unattended worker pools"
    assert count(html, "#row-1 [data-provider=claude]") == 1
    assert count(html, "#row-1 [data-status=working]") == 2

    bare =
      rendered_to_string(~H"""
      <.list_row id="row-2">
        <:title>Only a title</:title>
      </.list_row>
      """)

    assert count(bare, "#row-2 .text-xs") == 0
  end

  test "needs_you_card: who asks, the question, answers and what happens if unanswered" do
    assigns = %{}

    html =
      rendered_to_string(~H"""
      <.needs_you_card
        id="ask-1"
        from="adrs dogfood"
        title="Merge adrs #434?"
        at={~U[2026-12-18 14:36:00Z]}
        now={~U[2026-12-18 14:40:00Z]}
      >
        Claude built it, Codex approved it.
        <:actions><button>Merge</button><button>Open run</button></:actions>
        <:footer>If you don't answer: it waits.</:footer>
      </.needs_you_card>
      """)

    assert text(html, "#ask-1-title") == "Merge adrs #434?"
    assert text(html, "#ask-1 header .uppercase") == "adrs dogfood"
    assert text(html, "#ask-1 time") == "4 min ago"
    assert count(html, "#ask-1 button") == 2
    assert text(html, "#ask-1 p") == "If you don't answer: it waits."
    assert count(html, "article#ask-1[aria-labelledby=ask-1-title]") == 1
  end
end
