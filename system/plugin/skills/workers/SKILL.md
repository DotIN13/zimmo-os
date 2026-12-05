---
name: workers
description: Agents working together on a ZimmoOS desktop. How to hand a piece of work to another agent and follow it (agent_list, agent_send, agent_wait, agent_stop), what the person sees of it, and the workers API (zimmo.workers) for an app whose page talks to the agents and directs them. Read before you split work with another agent or build an app that commands agents.
---

# Workers: agents working together

The agents on a desktop are its **workers**. Each has a name, a role, a reach of its own
(what it may read and write) and a conversation with the person. One can hand work to
another; an app can direct them from its page.

## Handing work to another agent

1. `agent_list`: who is there, what each is for, and whether it is working.
2. `agent_send { to, text, reply: true }`: a piece of work, as a task of its own under yours.
   It answers the task's id. With `reply`, the other agent's answer comes back to you as a
   message when it is done.
3. `agent_wait { id, wait }`: wait (up to 60 seconds a call) for it to end, and read what the
   agent said. Call it again if it is not over.
4. `agent_stop { id }`: call the work off. Only tasks you handed over.

Rules that make this go well:

- **Write the order whole.** The other agent knows nothing of your conversation. Say what to
  make or find, where, in what form, and anything the person told you that it needs.
- **Choose by role and reach.** An agent can only do what its own reach allows: handing it
  work does not lend it yours.
- **Do not say a thing is done before the worker has said so.** Say plainly when one fails, or
  when there is no worker for the job.
- The person sees it all: the task in the task list under yours, with its Stop, and the
  hand-over in both conversations. `task_undo` on your task takes the handed work back too.
- Do not hand over what you can do yourself in a step. A hand-over costs a turn and a
  briefing.

## Making agents

Only the person makes, changes and retires agents (`agent_manage`), or an app that holds
`workers`, for its own worker (below). An agent's `brief` is what its session is told of who
it is, beyond its role.

## The workers API, for an app

An app that holds the capability `workers` (in its manifest; the person grants it, and an
agent's own app does not get it by asking) talks to the agents from its page:

```js
const { workers } = await zimmo.workers.list();
// [{ id, name, role, status, state, model, app, tasks }]   status: working, idle, stopped, waiting on you

const { worker } = await zimmo.workers.ensure({ name: "Scribe", role: "Writes things down", brief: "Who it is, at length", model: "anthropic/haiku" });
// the app's own worker, made the first time. It holds no reach of its own.

const { task } = await zimmo.workers.send(worker.id, "Write a note about the tram");
const { items, state } = await zimmo.workers.chat(worker.id, { limit: 60 });
// items: { n, kind: "user" | "assistant" | "tool" | "notice", text, streaming, name, from, … } as the person sees them

const stop = zimmo.workers.on((e) => {
  // e.type "shell.chat": { agent, item } a whole item, { agent, n, field, delta } words arriving,
  //                      { agent, state } thinking, streaming, tool, waiting, idle; { agent, reset }
  // e.type "shell.agents" the roster changed;  "task.changed" a task moved on
});
await zimmo.workers.stop(worker.id);     // ends what it is doing now
await zimmo.workers.fresh(worker.id);    // a new conversation: it forgets the old one
```

- **What the page asks is carried out as the person's own word.** A message is a task of
  theirs, in the task list, with its Stop. The page never acts as an agent.
- **The app's own worker has no hands.** `ensure` gives it no reach, so it can only ask the
  other workers, with `agent_list`, `agent_send`, `agent_wait` and `agent_stop`, each within
  its own reach. Its `brief` says who it is and how it is to speak.
- Draw its conversation from `chat` once, then keep it current from `on`: an item replaces the
  one with the same `n`; a `delta` is added to that item's field.
- A reply can carry marks for the page to act on (a mood, a number) as long as the brief says
  how to write them and the page takes them out before showing the words.

A companion app is built this way: its page is the face, its own worker the mind, and the
other workers the hands.
