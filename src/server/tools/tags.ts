import { z } from "zod";

import { type Tool, tool } from "./shared.ts";

/** Local vocabulary changes are reversible, like editing a note. */
export function tagTools(tags: import("../tags.ts").TagStore): Tool[] {
  const Name = z.string().trim().min(1).max(200);
  return [
    tool(
      "search_by_tags",
      "Find stored items by canonical tags or aliases. At depth 0 require every tag; at depths 1 to 3 include graph neighbors, with direct matches first. Item keys can be passed to tag_item.",
      z.object({
        tags: z.array(Name).min(1).max(12),
        expand: z.number().int().min(0).max(3).default(0),
        limit: z.number().int().min(1).max(100).default(30),
      }),
      async ({ tags: names, expand, limit }) => tags.search(names, expand, limit),
    ),
    tool(
      "list_tags",
      "The shared vocabulary: canonical names, aliases, descriptions, counts, and proposed synonym merges. Optionally inspect one tag's graph neighbors.",
      z.object({ tag: Name.optional() }),
      async ({ tag }) => ({
        tags: tags.list(),
        neighbors: tag ? tags.neighbors(tag) : [],
        proposed_merges: tags.proposals(),
        failed_items: tags.failures(),
        ...tags.status(),
      }),
    ),
    tool(
      "tag_item",
      "Add manual tags to a stored item by its stable key (record:, job:, message:, work:, action:, issue: or pr:). Automatic updates preserve these tags.",
      z.object({ item: z.string().min(1), tags: z.array(Name).min(1).max(30) }),
      async ({ item, tags: names }) => ({ tags: tags.tagItem(item, names) }),
    ),
    tool(
      "merge_tags",
      "Merge a source tag into a target, preserving item assignments, aliases, and relations. Old names remain searchable aliases.",
      z.object({ source: Name, target: Name }),
      async ({ source, target }) => ({ name: tags.merge(source, target) }),
    ),
    tool(
      "rename_tag",
      "Rename a canonical tag, retaining the old name as an alias.",
      z.object({ name: Name, next: Name }),
      async ({ name, next }) => ({ name: tags.rename(name, next) }),
    ),
    tool(
      "describe_tag",
      "Create or describe a tag and add synonymous aliases. Distinct existing tags must be merged explicitly.",
      z.object({
        name: Name,
        aliases: z.array(Name).max(20).default([]),
        description: z.string().max(300).default(""),
      }),
      async ({ name, aliases, description }) => ({ name: tags.define(name, aliases, description) }),
    ),
    tool(
      "retry_tagging",
      "Retry pending topic classification after fixing a provider failure. Optionally restrict to one item key.",
      z.object({ item: z.string().min(1).optional() }),
      async ({ item }) => ({ retried: tags.retry(item) }),
    ),
    tool(
      "relate_tags",
      "Add an explicit graph relation, for example elixir under beam or sprites under fly. Relations expand queries in either direction.",
      z.object({ from: Name, to: Name, relation: z.string().min(1).max(100) }),
      async ({ from, to, relation }) => {
        tags.relate(from, to, relation);
        return { ok: true };
      },
    ),
  ];
}
