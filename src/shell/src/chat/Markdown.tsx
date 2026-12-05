// An agent's words with a little form: the tree from markdown.ts as elements. Paragraphs, lists,
// headings, code, tables, quotes; bold, italic, code and links inside them. Built as elements,
// never as markup.

import { createMemo, For } from "solid-js";
import type { JSX } from "@solidjs/web";
import { blocks, type Block, type Inline } from "./markdown.ts";

function spans(list: Inline[]): JSX.Element {
	return list.map((span) => {
		switch (span.kind) {
			case "text":
				return span.text;
			case "code":
				return <code>{span.text}</code>;
			case "strong":
				return <b>{spans(span.spans)}</b>;
			case "em":
				return <i>{spans(span.spans)}</i>;
			case "strike":
				return <s>{spans(span.spans)}</s>;
			case "link":
				return (
					<a href={span.href} target="_blank" rel="noopener noreferrer">
						{spans(span.spans)}
					</a>
				);
		}
	});
}

function block(b: Block): JSX.Element {
	switch (b.kind) {
		case "paragraph":
			return <p>{spans(b.spans)}</p>;
		case "heading": {
			// a conversation is a small panel: the largest heading is an h3
			const level = Math.min(6, b.level + 2);
			if (level === 3) return <h3>{spans(b.spans)}</h3>;
			if (level === 4) return <h4>{spans(b.spans)}</h4>;
			if (level === 5) return <h5>{spans(b.spans)}</h5>;
			return <h6>{spans(b.spans)}</h6>;
		}
		case "code":
			return <pre class="code">{b.text}</pre>;
		case "list": {
			const items = b.items.map((item) => <li style={item.depth ? { "margin-left": `${item.depth * 16}px` } : undefined}>{spans(item.spans)}</li>);
			return b.ordered ? <ol start={b.start}>{items}</ol> : <ul>{items}</ul>;
		}
		case "quote":
			return <blockquote>{spans(b.spans)}</blockquote>;
		case "table":
			return (
				<div class="table">
					<table>
						<thead>
							<tr>{b.head.map((cell, i) => <th style={b.align[i] ? { "text-align": b.align[i] ?? undefined } : undefined}>{spans(cell)}</th>)}</tr>
						</thead>
						<tbody>{b.rows.map((row) => <tr>{row.map((cell, i) => <td style={b.align[i] ? { "text-align": b.align[i] ?? undefined } : undefined}>{spans(cell)}</td>)}</tr>)}</tbody>
					</table>
				</div>
			);
		case "rule":
			return <hr />;
	}
}

/** The text as formed elements. It is parsed again only when the text changes (an answer that has settled does not). */
export function Markdown(props: { text: string }) {
	const tree = createMemo(() => blocks(String(props.text ?? "")));
	return <For each={tree()}>{(b) => block(b)}</For>;
}
