defmodule FioWeb.Shell do
  @moduledoc """
  `on_mount` for every screen: assigns what the shell draws on every page
  (the needs-you count and the owners in the navigation) and keeps it live
  by following Attention and Owners on PubSub. The hook lets each message
  through to the screen too, so a screen can react to the same change.
  """

  import Phoenix.Component, only: [assign: 2]
  import Phoenix.LiveView, only: [attach_hook: 4, connected?: 1]

  alias FioWeb.Sources

  def on_mount(:default, _params, _session, socket) do
    if connected?(socket) do
      Sources.attention().subscribe()
      Sources.owners().subscribe()
    end

    {:cont,
     socket
     |> assign_shell()
     |> attach_hook(:shell, :handle_info, &refresh/2)}
  end

  defp refresh({facility, _change}, socket) when facility in [:attention, :owners],
    do: {:cont, assign_shell(socket)}

  defp refresh(_message, socket), do: {:cont, socket}

  @doc "Re-reads the shell's data into `:shell_counts` and `:shell_owners`."
  @spec assign_shell(Phoenix.LiveView.Socket.t()) :: Phoenix.LiveView.Socket.t()
  def assign_shell(socket) do
    {:ok, %{"items" => items}} = Sources.attention().list(%{})
    {:ok, %{"owners" => owners}} = Sources.owners().list(%{})

    assign(socket,
      shell_counts: if(items == [], do: %{}, else: %{needs_you: length(items)}),
      shell_owners: Enum.map(owners, &%{name: &1["name"], status: &1["state"]})
    )
  end
end
