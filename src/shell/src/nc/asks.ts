// Which notifications still wait on the person, and how one is answered.

import { call } from "../core/client.ts";
import { actorOf, S } from "../core/store.ts";
import type { Notice } from "../core/types.ts";

/** An ask: it has buttons and no answer yet. An Undo offer is a tell, not an ask. */
export const isAsk = (n: Notice) => !!n.actions?.length && !n.answer && !n.expired && !n.data?.undo;
/** The asks still waiting on the person, newest first. */
export const unanswered = (): Notice[] => (S.m?.notifications.filter(isAsk) ?? []).reverse();
/** Who an ask or a tell is about: the agent a Core ask stands for, else who sent it. */
export const subject = (n: Notice) => actorOf(n.about ?? n.from);

/** What an answer does, as the person's call. `grant: "task"` makes it a standing grant (U3). */
export const answer = (n: Pick<Notice, "id">, action: string, extra: Record<string, unknown> = {}) => call("notify_answer", { id: n.id, action, ...extra });
