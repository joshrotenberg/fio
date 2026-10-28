import { ArrowUp, MessageCircle } from "lucide-react";
import { useState } from "react";
import type { Job } from "../../../shared/jobs.ts";
import type { ItemContext } from "../../../shared/schema.ts";
import { answerOptions } from "../../lib/answers.ts";
import { AuthError, api } from "../../lib/api.ts";
import { jobContext } from "../../lib/discussion.ts";
import { relativeTime } from "../Panels.tsx";
import { Refs } from "../Refs.tsx";
import { Button, Item } from "./ui.tsx";

export function AttentionRow({
  job,
  item,
  onChange,
  onDiscuss,
}: {
  job: Job;
  item: NonNullable<Job["result"]>["attention"][number];
  onChange: () => void;
  onDiscuss: (context: ItemContext) => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const answer = async (value: string) => {
    setSending(true);
    setError(null);
    try {
      await api.answer(job.id, item.id, value);
      onChange();
    } catch (e) {
      if (e instanceof AuthError) throw e;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };
  const options = answerOptions(item);
  return (
    <Item
      repo={job.project}
      tags={job.tags}
      onDiscuss={() => onDiscuss(jobContext(job, item))}
      icon={<MessageCircle size={14} className="text-brand" />}
      title={<Refs text={item.text} repo={job.project} />}
      detail={`${item.kind} from ${job.harness ?? job.kind}, ${relativeTime(job.finished_at ?? job.created_at)}`}
    >
      {options.map((o) => (
        <Button
          key={o.value}
          primary={o.recommended}
          wide={o.long}
          disabled={sending}
          onClick={() => void answer(o.value)}
        >
          {o.label}
        </Button>
      ))}
      {item.kind === "question" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) void answer(text.trim());
          }}
          className="flex min-w-0 basis-full gap-1.5 md:basis-auto md:flex-1"
        >
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Answer"
            aria-label="Answer"
            className="min-w-0 flex-1 rounded-lg border border-line bg-paper px-2 py-1 text-base md:text-sm"
          />
          <button
            type="submit"
            aria-label="Send answer"
            disabled={sending || !text.trim()}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white disabled:opacity-40 pointer-coarse:h-10 pointer-coarse:w-10"
          >
            <ArrowUp size={14} />
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="basis-full text-xs text-bad">
          Request failed: {error}
        </p>
      )}
      {item.kind === "discuss" && (
        <Button onClick={() => onDiscuss(jobContext(job, item))}>Discuss</Button>
      )}
      <Button disabled={sending} end onClick={() => void answer(DONE)}>
        Done
      </Button>
    </Item>
  );
}

/** The answer recorded when the person clears an item without choosing anything. */
const DONE = "(done)";
