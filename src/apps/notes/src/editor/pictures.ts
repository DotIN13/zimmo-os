// Pictures in a note. In the Markdown a picture is `![words](place)`, and the place is one of:
//
//   a file beside the note   "Harbour.png", "pictures/map.png", "~/Pictures/sunset.png"
//   an address on the web    "https://…"  (through the Core's proxy, when Notes may reach the web)
//   the picture itself       "data:image/png;base64,…"
//
// A window's page cannot read files: it asks the shell (zimmo.host), which checks the app's
// capabilities and hands back the picture as a data address. A picture pasted, dropped or chosen
// is saved as a file beside the note, also by the shell, and the note points at it by name.

const cache = new Map<string, string>(); // place → the address the page can show

/** A place written in a note as a ZimmoOS path. */
export function pathOf(src: string): string {
	let p = src;
	try {
		p = decodeURI(src);
	} catch {}
	const file = zimmo.init?.file ?? "/";
	if (p.startsWith("~/")) p = (zimmo.init?.home ?? "") + p.slice(1);
	else if (!p.startsWith("/")) p = file.slice(0, file.lastIndexOf("/")) + "/" + p;
	const out: string[] = [];
	for (const seg of p.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") out.pop();
		else out.push(seg);
	}
	return "/" + out.join("/");
}

const isWeb = (src: string) => /^https?:\/\//i.test(src);
const isData = (src: string) => /^data:image\//i.test(src);

async function load(src: string): Promise<string | null> {
	if (isData(src)) return src;
	if (isWeb(src)) return zimmo.net(src);
	// `max` asks for the picture at a size fit to read
	const got = await zimmo.host("picture", { path: pathOf(src), max: 1600 });
	return got?.url ?? null;
}

/** Shows the picture at `src` in an <img>, now if it is known and when it arrives if not. */
export function show(img: HTMLImageElement, src: string): void {
	img.dataset.src = src;
	img.classList.remove("broken");
	const known = cache.get(src);
	if (known) {
		img.src = known;
		return;
	}
	img.classList.add("wait");
	const done = (url: string | null) => {
		if (img.dataset.src !== src) return;
		img.classList.remove("wait");
		if (url) img.src = url;
		else {
			img.removeAttribute("src");
			img.classList.add("broken");
		}
	};
	img.onerror = () => {
		cache.delete(src);
		done(null);
	};
	load(src).then(
		(url) => {
			if (url) cache.set(src, url);
			done(url);
		},
		() => done(null),
	);
}

/** A file changed on disk: the pictures of that file are read again. */
export function refresh(path: string, root: HTMLElement): void {
	for (const [src] of cache) if (!isWeb(src) && !isData(src) && pathOf(src) === path) cache.delete(src);
	for (const img of root.querySelectorAll<HTMLImageElement>("img[data-src]")) {
		const src = img.dataset.src ?? "";
		if (!isWeb(src) && !isData(src) && pathOf(src) === path) show(img, src);
	}
}

const base64Of = (blob: Blob) =>
	new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(",") + 1));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});

const EXT: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/svg+xml": ".svg" };

/**
 * Saves a picture beside the note and answers the place to write in the note. The shell picks a
 * free name. Throws when the shell does not save it (it wants the person's own click or key press).
 */
export async function save(blob: Blob & { name?: string }): Promise<string> {
	const ext = EXT[blob.type] ?? ".png";
	// what the clipboard calls every picture is no name at all
	let name = blob.name && !/^image\.\w+$/i.test(blob.name) ? blob.name : "Picture" + ext;
	if (!/\.\w+$/.test(name)) name += ext;
	const out = await zimmo.host("saveBeside", { name, base64: await base64Of(blob) });
	const saved = String(out?.path ?? "").split("/").pop();
	if (!saved) throw new Error("The picture was not saved");
	return encodeURI(saved);
}
