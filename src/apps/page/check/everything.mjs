// A page with every part of the catalog zimmo/basic@1 on it, and data for each: what the checks
// open to see that each part draws, edits and keeps its state. `EVERYTHING` is a .jui file's state.

const PIXEL = "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='120'%3E%3Crect width='320' height='120' fill='%23b9c6e8'/%3E%3Ccircle cx='60' cy='60' r='30' fill='%23ffffff'/%3E%3C/svg%3E";

export const EVERYTHING = {
	catalog: "zimmo/basic@1",
	spec: {
		type: "Stack",
		summary: "Everything: {count(/items, done)} of {count(/items)} done",
		children: [
			{ type: "Heading", text: "Everything" },
			{ type: "Byline", actor: "ana", text: "{count(/items, done)} of {count(/items)} done, {/total | money('EUR')}" },
			{ type: "Row", children: [{ type: "Badge", text: "Draft" }, { type: "Badge", text: "On time", tone: "good" }, { type: "Badge", text: "Late", tone: "bad" }, { type: "Spacer" }, { type: "Text", tone: "muted", text: "Updated {date(/date, 'relative')}" }] },
			{ type: "Callout", tone: "warn", title: "Mind the tram", text: "Line **28** is full by ten. See [the timetable](https://example.com/tram)." },
			{ type: "Rich", text: "A line with **bold**, *italic* and `code`.\n- one bullet\n- another, with a [link](https://example.com)" },
			{ type: "Divider" },
			{
				type: "Grid",
				min: 150,
				children: [
					{ type: "Stat", label: "Budget", value: { $bind: "/total" }, format: "money", note: "of €2,000", tone: "good" },
					{ type: "Stat", label: "Booked", value: { $expr: "count(/items, done) / count(/items)" }, format: "percent" },
					{ type: "Countdown", label: "Leaving in", to: { $bind: "/date" }, done: "Gone" },
					{ type: "Card", title: "A card", text: "With a line of words.", children: [{ type: "Text", text: "And a child." }] },
				],
			},
			{ type: "Progress", label: "Booked", value: { $expr: "count(/items, done)" }, max: { $expr: "count(/items)" } },
			{ type: "Meter", label: "Luggage", value: { $bind: "/kilos" }, min: 0, max: 23, high: 20, unit: "kg" },
			{
				type: "Tabs",
				children: [
					{ type: "Tab", label: "List", id: "list", children: [{ type: "Checklist", items: { $bind: "/items" }, addable: true }] },
					{ type: "Tab", label: "Costs", id: "costs", children: [{ type: "Table", rows: { $bind: "/rows" }, editable: true, columns: [{ key: "what", label: "What" }, { key: "cost", label: "Cost", kind: "number", format: "money", total: "sum" }, { key: "paid", label: "Paid", kind: "check" }, { key: "when", label: "When", kind: "date" }, { key: "by", label: "By", kind: "select", options: ["Ana", "Scout"] }] }] },
					{ type: "Tab", label: "Reading", id: "reading", children: [{ type: "List", ordered: true, items: { $bind: "/reading" } }] },
				],
			},
			{
				type: "Accordion",
				children: [
					{ type: "Section", title: "People", open: true, children: [{ type: "Repeat", items: { $bind: "/people" }, item: { type: "Card", title: "{= name}", text: "{= role}", children: [{ type: "Field", label: "Coming", kind: "toggle", bind: "./coming" }] }, empty: { type: "Empty", title: "Nobody yet" } }] },
					{ type: "Section", title: "Charts", open: true, children: [{ type: "Row", children: [{ type: "Chart", kind: "bars", title: "Spend by day", data: { $bind: "/days" }, unit: "EUR" }, { type: "Chart", kind: "line", title: "Steps", data: { $bind: "/steps" } }, { type: "Chart", kind: "ring", title: "Packed", value: 3, max: 4 }] }] },
					{ type: "Section", title: "Closed at first", children: [{ type: "Text", text: "Now open." }] },
				],
			},
			{ type: "Heading", size: "medium", text: "Fields" },
			{ type: "Field", label: "Name", bind: "/name", help: "As on the passport." },
			{ type: "Field", label: "Email", bind: "/email", placeholder: "ana@example.com" },
			{ type: "Field", label: "Notes", kind: "long", bind: "/texts/notes" },
			{ type: "Field", label: "Nights", kind: "number", bind: "/nights", min: 1, max: 14 },
			{ type: "Field", label: "Leaving", kind: "date", bind: "/date" },
			{ type: "Field", label: "At", kind: "time", bind: "/time" },
			{ type: "Field", label: "Seat", kind: "select", bind: "/seat", options: ["Window", "Aisle", { value: "mid", label: "Middle" }] },
			{ type: "Field", label: "Meal", kind: "radio", bind: "/meal", options: ["Fish", "Vegetable"] },
			{ type: "Field", label: "Window blind down", kind: "toggle", bind: "/blind" },
			{ type: "Field", label: "Luggage", kind: "slider", bind: "/kilos", min: 0, max: 23 },
			{ type: "Field", label: "Travellers", kind: "stepper", bind: "/people_count", min: 1, max: 6 },
			{ type: "Field", label: "Label colour", kind: "color", bind: "/colour", options: ["#007aff", "#34c759", "#ff9500"] },
			{ type: "Timer", label: "Packing time", bind: "/timer" },
			{ type: "Picture", src: PIXEL, alt: "A pale blue box with a white dot", caption: "A picture from the data" },
			{ type: "Buttons", children: [{ type: "Button", label: "Book it", kind: "primary", action: "book", input: { id: 3 }, submit: true }, { type: "Button", label: "One more night", icon: "plus", set: { "/nights": { $expr: "/nights + 1" } } }, { type: "Button", label: "Cancel", kind: "quiet", action: "cancel" }] },
			{ type: "Text", when: "/nights > 10", tone: "warn", text: "That is a long stay." },
			{ type: "Empty", title: "Nothing here yet", text: "Add the first thing.", label: "Add", action: "add-first" },
			{ type: "Sparkle", text: "not in the catalog" },
		],
	},
	data: {
		name: "Ana",
		email: "",
		texts: { notes: "Window seat if there is one." },
		nights: 3,
		date: "2026-12-12",
		time: "08:10",
		seat: "Window",
		meal: "Fish",
		blind: false,
		kilos: 12,
		people_count: 2,
		colour: "#007aff",
		total: 1234.5,
		timer: { running: false, since: null, elapsed: 65000 },
		items: [{ label: "Flights", done: true, note: "Morning flight, 08:10" }, { label: "Hotel", done: false }, { label: "Tram tickets", done: false }, { label: "Dinner on Friday", done: false }],
		rows: [{ what: "Flights", cost: 180, paid: true, when: "2026-12-01", by: "Ana" }, { what: "Hotel", cost: 240, paid: false, when: "2026-12-12", by: "Scout" }, { what: "Tram", cost: 13, paid: false, when: "", by: "Ana" }],
		reading: [{ label: "The Night Train to Lisbon", note: "Pascal Mercier" }, "The Book of Disquiet"],
		people: [{ name: "Ana", role: "Books the flights", coming: true }, { name: "Scout", role: "Compares hotels", coming: false }],
		days: [{ label: "Mon", value: 40 }, { label: "Tue", value: 95 }, { label: "Wed", value: 20 }, { label: "Thu", value: 64 }],
		steps: [4200, 8100, 6500, 12000, 9800],
	},
};

/** A small page for the two-screens checks: a list, a table and two fields. */
export const PLAN = {
	catalog: "zimmo/basic@1",
	spec: {
		type: "Stack",
		children: [
			{ type: "Heading", text: "Plan" },
			{ type: "Checklist", items: { $bind: "/items" }, addable: true },
			{ type: "Table", rows: { $bind: "/rows" }, editable: true, columns: [{ key: "what" }, { key: "cost", kind: "number" }] },
			{ type: "Field", label: "Name", bind: "/name" },
			{ type: "Field", label: "City", bind: "/city" },
			{ type: "Field", label: "Notes", kind: "long", bind: "/texts/notes" },
		],
	},
	data: { name: "Ana", city: "Lisbon", texts: { notes: "" }, items: [{ label: "Flights", done: false }, { label: "Hotel", done: false }, { label: "Tram", done: false }], rows: [{ what: "Flights", cost: 180 }, { what: "Hotel", cost: 240 }] },
};
