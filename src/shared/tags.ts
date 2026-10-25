/** Keys are stable across panels, tools, and the persisted tag index. */
export type TaggedItem = {
  key: string;
  kind: string;
  project: string;
  title: string;
  text: string;
  url: string | null;
  updated_at: number;
  tags: string[];
};

export type Tag = {
  name: string;
  aliases: string[];
  description: string;
  items: number;
};

export type TagNeighbor = { name: string; weight: number; relation: string | null };
export type TagHit = TaggedItem & { matched: number; score: number };
export type TagView = {
  tags: Tag[];
  selected: string[];
  neighbors: TagNeighbor[];
  items: TagHit[];
  pending: number;
  failed: number;
};
