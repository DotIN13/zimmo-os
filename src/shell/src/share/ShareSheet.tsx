// The share sheet (spec §8.1): sharing a file through the person's web Core, who it is shared
// with and what each may do, their agents, the notes on it, and taking a share up or ending it.
// With an account on Zimmo Cloud a file is shared with people by their email or handle (§8.5).
// It is drawn by the shell itself: sharing is the person's own act, never a page's.

import { createSignal, For, Show } from "solid-js";
import { call } from "../core/client.ts";
import { actorOf, S } from "../core/store.ts";
import { fail, flash } from "../desktop/actions.tsx";
import { Avatar, Icon } from "../ui/kit.tsx";
import { sheet, SheetBox } from "../ui/sheet.tsx";
import { faceOf, loadShares, peopleOf, shareOf, sharing, syncsHere, theirsOf, type Member, type Person, type Share } from "./shares.ts";

const ROLES: [string, string, string][] = [
	["viewer", "Viewer", "looks"],
	["commenter", "Commenter", "looks and leaves notes"],
	["editor", "Editor", "changes the file"],
];
/** What someone a file is shared with by account may do. */
const ACCOUNT_ROLES: [string, string][] = [
	["viewer", "Viewer"],
	["editor", "Editor"],
];
const roleName = (role: string) => (role === "owner" ? "Owner" : (ROLES.find((r) => r[0] === role)?.[1] ?? role));

/** Opens the sheet for a file; with none, for taking up an invitation. */
export function shareSheet(file?: { path: string; name: string }) {
	void loadShares();
	sheet((close) => <ShareSheet file={file} close={close} />);
}

function copy(text: string) {
	navigator.clipboard.writeText(text).then(
		() => flash("Copied"),
		() => flash(text),
	);
}

function ShareSheet(props: { file?: { path: string; name: string }; close: () => void }) {
	const share = () => shareOf(props.file?.path);
	const [busy, setBusy] = createSignal(false);
	const [role, setRole] = createSignal("viewer");
	const [priv, setPriv] = createSignal(false);
	const waiting = () => sharing().shares.filter((s) => s.waiting && !s.ended);
	const people = () => peopleOf(props.file?.path);
	const theirs = () => theirsOf(props.file?.path);
	let relay: HTMLInputElement | undefined;
	let code: HTMLInputElement | undefined;
	let note: HTMLInputElement | undefined;

	/** One ask of the Core; the sheet follows what comes of it. */
	const ask = (input: Record<string, unknown>, then?: (out: Record<string, unknown>) => void) => {
		setBusy(true);
		call("share_create", input)
			.then((out) => then?.(out as Record<string, unknown>), fail)
			.finally(() => (setBusy(false), void loadShares()));
	};
	const first = () => (sharing().relay ? {} : { relay: relay?.value.trim() });
	const invite = (link: boolean) => ask({ path: props.file?.path, role: role(), ...(link ? { with: ["link"] } : {}), ...(!share() && priv() ? { private: true } : {}), ...first() });
	const accept = () =>
		code?.value.trim() &&
		ask({ accept: code.value.trim(), ...first() }, (out) => {
			const got = out.share as Share | undefined;
			// a private share is let in by its owner's ZimmoOS: until then there is nothing here to open
			flash(out.waiting ? `It appears in Shared with me once ${got?.owner.name ?? "its owner"}'s ZimmoOS is on line and lets this one in` : `${got?.name || "The file"} is in Shared with me`);
			props.close();
		});
	const forget = (s: Share) => call("share_remove", { share: s.id }).catch(fail).finally(() => void loadShares());
	const leave = () => call("share_remove", { path: props.file?.path }).then(() => (flash("You left it. Your copy is in the Trash."), props.close()), fail).finally(() => void loadShares());
	const end = (s: Share) => call("share_remove", { path: s.path }).then(() => (flash(s.role === "owner" ? "No longer shared" : "You left the share"), props.close()), fail).finally(() => void loadShares());

	const WebCore = () => (
		<Show when={!sharing().relay}>
			<label class="field">
				Your web Core
				<input ref={relay} type="url" placeholder="https://core.example.com" aria-label="Your web Core's address" />
				<span class="hint">Shared files sync through it. Only what you share leaves this machine.</span>
			</label>
		</Show>
	);

	return (
		<SheetBox label="Share" onDim={props.close}>
			<Show
				when={props.file}
				fallback={
					<>
						<h2>Take up an invitation</h2>
						<p class="lead">The file appears in Shared with me and stays in step with everyone it is shared with.</p>
						<WebCore />
						<label class="field">
							Invitation
							<input ref={code} type="text" placeholder="The code you were given" aria-label="Invitation code" autocomplete="off" onKeyDown={(e) => e.key === "Enter" && accept()} />
						</label>
						<Show when={waiting().length}>
							<div class="rows share-waiting" role="list" aria-label="Waiting to be let in">
								<For each={waiting()} keyed={(s) => s.id}>
									{(s) => (
										<div class="row" role="listitem">
											<Icon name="lock" size={15} />
											<span class="text">
												<span class="label">{`A private file from ${s().owner.name}`}</span>
												<span class="detail">{`Waiting for ${s().owner.name}'s ZimmoOS to be on line`}</span>
											</span>
											<button class="mini" title="Forget this invitation" aria-label={`Forget the invitation from ${s().owner.name}`} onClick={() => forget(s())}>
												<Icon name="x" size={14} />
											</button>
										</div>
									)}
								</For>
							</div>
						</Show>
						<div class="buttons">
							<button onClick={props.close}>Cancel</button>
							<button class="primary" disabled={busy()} onClick={accept}>
								Take it up
							</button>
						</div>
					</>
				}
			>
				{(file) => (
					<Show
						when={!theirs()}
						fallback={
							<>
								<h2>{`${file().name} is shared with you`}</h2>
								<p class="lead">{`${theirs()?.owner.name || theirs()?.owner.handle || "Its owner"} shared it with you through Zimmo Cloud. ${theirs()?.role === "editor" ? "What you change reaches them, and what they change reaches you." : "You can look at it. What they change reaches you."}`}</p>
								<div class="buttons">
									<button class="danger" onClick={leave}>
										Leave
									</button>
									<button class="primary" onClick={props.close}>
										Done
									</button>
								</div>
							</>
						}
					>
						<h2>{share() || people().length ? `${file().name} is shared` : `Share ${file().name}`}</h2>
						<Show
							when={share()}
							fallback={
								<>
									<p class="lead">Everyone you share it with works on the same file. You choose what each may do.</p>
									<AccountPeople path={file().path} people={people()} />
									<WebCore />
									<div class="rows">
										<div class="row">
											<span class="text">
												<span class="label">Private</span>
												<span class="detail">The web Core passes the file on and cannot read it. People open it in ZimmoOS, once yours has let them in. No link for browsers.</span>
											</span>
											<button class="switch" role="switch" aria-checked={priv() ? "true" : "false"} aria-label="Share privately" onClick={() => setPriv(!priv())} />
										</div>
									</div>
								</>
							}
						>
							{(s) => (
								<>
									<p class="lead">
										{s().role === "owner" ? "You are the owner." : `${s().owner.name} shared it with you as ${roleName(s().role).toLowerCase()}.`} {s().private ? "Private: the web Core cannot read it." : ""}{" "}
										{sharing().connected ? "In step with the web Core." : "Off line: changes wait and are merged when the line is back."}
									</p>
									<div class="rows share-people" role="list" aria-label="Who it is shared with">
										<For each={s().with} keyed={(m) => m.account}>
											{(m) => <MemberRow share={s()} member={m()} ask={ask} />}
										</For>
									</div>
									<AccountPeople path={file().path} people={people()} />
								</>
							)}
						</Show>
						<Show when={!share() || share()?.role === "owner"}>
							<div class="rows share-invites">
								<div class="row">
									<span class="text">
										<span class="label">Invite someone</span>
										<span class="detail">{(share() ? share()?.private : priv()) ? "An invitation is for one person, who takes it up in ZimmoOS." : "An invitation is for one person. A link is for anyone who has it."}</span>
									</span>
									<select class="pick" aria-label="What the person invited may do" value={role()} onChange={(e) => setRole(e.currentTarget.value)}>
										<For each={ROLES}>{(r) => <option value={r[0]}>{r[1]}</option>}</For>
									</select>
								</div>
								<div class="row make">
									<button class="chip" disabled={busy()} onClick={() => invite(false)}>
										Make an invitation
									</button>
									<Show when={share() ? !share()?.private : !priv()}>
										<button class="chip" disabled={busy()} onClick={() => invite(true)}>
											Make a link
										</button>
									</Show>
								</div>
								<Show when={share()}>
									{(s) => (
										<>
											<For each={Object.entries(s().invites)} keyed={(i) => i[0]}>
												{(i) => (
													<button class="row invite" title="Copy the invitation" onClick={() => copy(i()[0])}>
														<Icon name="user-plus" size={15} />
														<span class="text">
															<code class="label">{i()[0]}</code>
															<span class="detail">{`For one ${roleName(i()[1].role).toLowerCase()}, not taken up yet`}</span>
														</span>
														<Icon name="copy" size={14} />
													</button>
												)}
											</For>
											<Show when={s().link}>
												{(l) => (
													<button class="row invite" title="Copy the link" onClick={() => copy(`${s().relay}/s/${l().code}`)}>
														<Icon name="globe" size={15} />
														<span class="text">
															<code class="label">{`${s().relay}/s/${l().code}`}</code>
															<span class="detail">{`Anyone with the link, as ${roleName(l().role).toLowerCase()}`}</span>
														</span>
														<Icon name="copy" size={14} />
													</button>
												)}
											</Show>
										</>
									)}
								</Show>
							</div>
						</Show>
						<Show when={share()}>
							{(s) => (
								<div class="rows share-notes" role="list" aria-label="Notes">
									<For each={s().notes} keyed={(n) => n.id}>
										{(n) => (
											<div class={["row note", { resolved: !!n().resolved }]} role="listitem">
												<Avatar actor={faceOf(n().by.account, n().by.name)} size={22} />
												<span class="text">
													<span class="label">{n().text}</span>
													<span class="detail">{n().resolved ? `${n().by.name}, resolved` : n().by.name}</span>
												</span>
												<Show when={!n().resolved}>
													<button class="mini" title="Resolve" aria-label={`Resolve the note ${n().text}`} onClick={() => ask({ path: s().path, note: { resolve: n().id } })}>
														<Icon name="check" size={14} />
													</button>
												</Show>
											</div>
										)}
									</For>
									<Show
										when={s().role !== "viewer"}
										fallback={
											<Show when={!s().notes.length}>
												<p class="row hint">No notes yet.</p>
											</Show>
										}
									>
										<div class="row">
											<input
												ref={note}
												class="note-field"
												type="text"
												placeholder="Leave a note beside the file"
												aria-label="Leave a note"
												maxlength={2000}
												onKeyDown={(e) => {
													if (e.key !== "Enter" || !note?.value.trim()) return;
													ask({ path: s().path, note: { path: "", text: note.value.trim() } });
													note.value = "";
												}}
											/>
										</div>
									</Show>
								</div>
							)}
						</Show>
						<div class="buttons">
							<Show when={share()}>{(s) => <button class="danger" onClick={() => end(s())}>{s().role === "owner" ? "Stop sharing" : "Leave"}</button>}</Show>
							<button class="primary" onClick={props.close}>
								Done
							</button>
						</div>
					</Show>
				)}
			</Show>
		</SheetBox>
	);
}

/** Sharing by account: who the file is shared with through Zimmo Cloud, and a line to add someone. */
function AccountPeople(props: { path: string; people: Person[] }) {
	const [busy, setBusy] = createSignal(false);
	const [role, setRole] = createSignal("viewer");
	let who: HTMLInputElement | undefined;
	const set = (person: string, as: string | null, then?: () => void) => {
		setBusy(true);
		call("share_create", { path: props.path, people: [{ who: person, role: as }] })
			.then(() => then?.(), fail)
			.finally(() => (setBusy(false), void loadShares()));
	};
	const add = () => {
		const person = who?.value.trim();
		if (!person || busy()) return;
		set(person, role(), () => {
			if (who) who.value = "";
			flash(`Shared with ${person}`);
		});
	};
	return (
		<Show
			when={sharing().account}
			fallback={
				<Show when={sharing().cloud !== "none"}>
					<p class="hint share-account-off">To share with someone by their email, sign this ZimmoOS in to Zimmo Cloud in Settings.</p>
				</Show>
			}
		>
			<Show when={syncsHere(props.path) || props.people.length} fallback={<p class="hint share-account-off">To share it with someone by their email, keep the file in a folder that syncs: Desktop, Documents or Pictures.</p>}>
				<div class="rows share-account" role="list" aria-label="People it is shared with through Zimmo Cloud">
					<For each={props.people} keyed={(p) => p.who}>
						{(p) => (
							<div class="row member" role="listitem">
								<Avatar actor={faceOf(p().who, p().who.replace(/^@/, ""))} size={26} />
								<span class="text">
									<span class="label who">{p().who}</span>
								</span>
								<select class="pick" aria-label={`What ${p().who} may do`} value={p().role} disabled={busy()} onChange={(e) => set(p().who, e.currentTarget.value)}>
									<For each={ACCOUNT_ROLES}>{(r) => <option value={r[0]}>{r[1]}</option>}</For>
								</select>
								<button class="mini" title={`Stop sharing with ${p().who}`} aria-label={`Stop sharing with ${p().who}`} disabled={busy()} onClick={() => set(p().who, null)}>
									<Icon name="x" size={14} />
								</button>
							</div>
						)}
					</For>
					<div class="row add">
						<input ref={who} class="note-field" type="text" placeholder="Email or handle" aria-label="Email or handle of someone to share with" autocomplete="off" autocapitalize="off" spellcheck={false} maxlength={200} onKeyDown={(e) => e.key === "Enter" && add()} />
						<select class="pick" aria-label="What they may do" value={role()} onChange={(e) => setRole(e.currentTarget.value)}>
							<For each={ACCOUNT_ROLES}>{(r) => <option value={r[0]}>{r[1]}</option>}</For>
						</select>
						<button class="chip" disabled={busy()} onClick={add}>
							Share
						</button>
					</div>
				</div>
			</Show>
		</Show>
	);
}

function MemberRow(props: { share: Share; member: Member; ask: (input: Record<string, unknown>) => void }) {
	const mine = () => props.share.role === "owner";
	const owner = () => props.member.role === "owner";
	const agents = () => Object.entries(props.member.agents ?? {});
	const here = () => props.share.here.some((h) => h.who.account === props.member.account);
	// the web Core lists them, and this ZimmoOS never invited them: they were handed no keys
	const unproven = () => !!props.share.unproven?.some((u) => u.account === props.member.account);
	// the person's own line shows their own face, as everywhere else in the shell
	const face = () => (props.member.account === sharing().relay?.account ? (actorOf(S.m?.person.id) ?? faceOf(props.member.account, props.member.name)) : faceOf(props.member.account, props.member.name));
	return (
		<div class="row member" role="listitem">
			<Avatar actor={face()} size={26} />
			<span class="text">
				<span class="label who">{props.member.name}</span>
				<Show when={here() || agents().length || unproven()}>
					<span class="detail">
						{unproven() ? "Not invited by you: handed no keys" : here() ? "Here now" : ""}
						<For each={agents()} keyed={(a) => a[0]}>
							{(a) => (
								<span class="agent">
									{`${a()[0]}, ${a()[1]}`}
									<Show when={mine()}>
										<button title="Let this agent work in its person's role again" aria-label={`Give ${a()[0]} its person's role again`} onClick={() => props.ask({ path: props.share.path, set: { account: props.member.account, agent: a()[0], role: null } })}>
											<Icon name="x" size={11} />
										</button>
									</Show>
								</span>
							)}
						</For>
					</span>
				</Show>
			</span>
			<Show when={mine() && !owner()} fallback={<span class="role">{roleName(props.member.role)}</span>}>
				<select class="pick" aria-label={`What ${props.member.name} may do`} value={props.member.role} onChange={(e) => props.ask({ path: props.share.path, set: { account: props.member.account, role: e.currentTarget.value } })}>
					<For each={ROLES}>{(r) => <option value={r[0]}>{r[1]}</option>}</For>
				</select>
				<button class="mini" title={`Take ${props.member.name} out`} aria-label={`Take ${props.member.name} out of the share`} onClick={() => props.ask({ path: props.share.path, set: { account: props.member.account, role: null } })}>
					<Icon name="x" size={14} />
				</button>
			</Show>
		</div>
	);
}
