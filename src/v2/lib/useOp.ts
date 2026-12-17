import { useCallback, useEffect, useState } from "react";
import { call, subscribe } from "../api/client";
import type { OpName, Ops } from "../api/types";

export interface OpState<T> {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
}

/** Run a read op, and run it again whenever a write op succeeds. */
export function useOp<K extends OpName>(op: K, input: Ops[K]["input"]): OpState<Ops[K]["output"]> {
  const key = JSON.stringify(input);
  const [state, setState] = useState<OpState<Ops[K]["output"]>>({
    data: undefined,
    error: undefined,
    loading: true,
  });

  const load = useCallback(() => {
    let live = true;
    call(op, JSON.parse(key) as Ops[K]["input"])
      .then((data) => live && setState({ data, error: undefined, loading: false }))
      .catch((error: Error) => live && setState((s) => ({ ...s, error, loading: false })));
    return () => {
      live = false;
    };
  }, [op, key]);

  useEffect(() => {
    let cancel = load();
    const unsub = subscribe(() => {
      cancel();
      cancel = load();
    });
    return () => {
      cancel();
      unsub();
    };
  }, [load]);

  return state;
}

export function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setMatch(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return match;
}
