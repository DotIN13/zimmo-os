// The few pieces every page here is made of.

type Kid = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(props)) {
		if (value === undefined || value === null || value === false) continue;
		if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
		else if (key in el && key !== "list" && key !== "form") (el as unknown as Record<string, unknown>)[key] = value;
		else el.setAttribute(key, String(value));
	}
	for (const kid of kids) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
	return el;
}

let timer = 0;
/** A line to the person, there for a moment. */
export function say(words: string) {
	const box = document.getElementById("say")!;
	box.textContent = words;
	box.classList.add("on");
	clearTimeout(timer);
	timer = window.setTimeout(() => box.classList.remove("on"), 4500);
}

/** A field with its name above it. */
export function field(label: string, props: Record<string, unknown>): { row: HTMLLabelElement; input: HTMLInputElement } {
	const input = h("input", props);
	return { row: h("label", { class: "field" }, h("span", {}, label), input), input };
}

/** How long ago, in a few words. */
export function ago(ms: number | null): string {
	if (!ms) return "never";
	const d = (Date.now() - ms) / 1000;
	if (d < 90) return "just now";
	if (d < 3600) return `${Math.round(d / 60)} minutes ago`;
	if (d < 86_400) return `${Math.round(d / 3600)} hours ago`;
	return new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}
