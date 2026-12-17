// A tiny hash router: #/, #/stream/regia, #/decision/d-cli, #/context/adrs

import { useEffect, useState } from "react";

export type Route =
  | { kind: "home" }
  | { kind: "stream"; id: string }
  | { kind: "decision"; id: string }
  | { kind: "context"; stream: string };

export function parseRoute(hash: string): Route {
  const [, kind, id] = hash.replace(/^#/, "").split("/");
  if (kind === "stream" && id) return { kind: "stream", id };
  if (kind === "decision" && id) return { kind: "decision", id };
  if (kind === "context" && id) return { kind: "context", stream: id };
  return { kind: "home" };
}

export function href(r: Route): string {
  switch (r.kind) {
    case "home":
      return "#/";
    case "stream":
      return `#/stream/${r.id}`;
    case "decision":
      return `#/decision/${r.id}`;
    case "context":
      return `#/context/${r.stream}`;
  }
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}
