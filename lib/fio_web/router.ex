defmodule FioWeb.Router do
  use FioWeb, :router

  pipeline :browser do
    plug :accepts, ["html"]
    plug :fetch_session
    plug :fetch_live_flash
    plug :put_root_layout, html: {FioWeb.Layouts, :root}
    plug :protect_from_forgery
    plug :put_secure_browser_headers
  end

  pipeline :api do
    plug :accepts, ["json"]
  end

  scope "/", FioWeb do
    pipe_through :browser

    # Until the Everything screen lands, the root shows Activity.
    live "/", ActivityLive
    live "/activity", ActivityLive
  end

  # Other scopes may use custom stacks.
  # scope "/api", FioWeb do
  #   pipe_through :api
  # end
end
