defmodule FioWeb.ShellTest do
  use FioWeb.ConnCase

  import Phoenix.LiveViewTest

  test "the shell has desktop navigation, a phone bottom bar and both themes", %{conn: conn} do
    {:ok, view, html} = live(conn, ~p"/activity")

    assert has_element?(view, "nav#nav")
    assert has_element?(view, "nav#bottom-bar.md\\:hidden")
    assert has_element?(view, "#pane-header h1", "Activity")

    # The current screen is marked in both navigations.
    assert has_element?(view, "#nav-activity[aria-current=page]")
    assert has_element?(view, "#dock-activity[aria-current=page]")

    # The root layout carries both themes and the toggle script.
    assert html =~ ~s([data-theme="fio"])
    assert html =~ ~s([data-theme="fio-dark"])
    assert html =~ "fio-theme"
    assert has_element?(view, "#theme-toggle-nav[data-theme-toggle]")
    assert has_element?(view, "#theme-toggle-bar[data-theme-toggle]")
  end

  test "screens that are not built are listed but are not links", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/activity")

    for s <- FioWeb.Layouts.screens() do
      if s.path do
        assert has_element?(view, "a#nav-#{s.id}[href='#{s.path}']"), "#{s.id} should link"
      else
        assert has_element?(view, "span#nav-#{s.id}[aria-disabled=true]"), "#{s.id} is muted"
        refute has_element?(view, "a#nav-#{s.id}")
      end
    end
  end

  test "the bottom bar carries only the phone screens", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/activity")

    for s <- FioWeb.Layouts.screens() do
      assert has_element?(view, "#dock-#{s.id}") == s.phone, "#{s.id}"
    end
  end
end
