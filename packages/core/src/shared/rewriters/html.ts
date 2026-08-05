import { ElementType, Parser } from "htmlparser2";
import { ChildNode, DomHandler, Element, Comment } from "domhandler";
import render from "dom-serializer";
import { URLMeta, rewriteUrl } from "@rewriters/url";
import { rewriteCss } from "@rewriters/css";
import { rewriteJs } from "@rewriters/js";
import { ScramjetContext } from "@/shared";
import { htmlRules } from "@/shared/htmlRules";
import { parseDeclarativeRefresh } from "@/shared/refresh";
import { bytesToBase64 } from "@/shared/util";
import { Tap } from "@/Tap";
import { RawHeaders } from "@mercuryworkshop/proxy-transports";
import { TrackedHistoryState } from "@/fetch";
import {
	Performance_now,
	atob,
	Object_entries,
	Object_keys,
	JSON_parse,
	JSON_stringify,
	TextEncoder_encode,
	Array_from,
	String_fromCodePoint,
	btoa,
	_URL,
} from "@/shared/snapshot";
import { flagEnabled } from "..";
import {
	getScriptBlockTypeString,
	isModuleScriptType,
	isScriptType,
} from "@/shared/mime";

export type ForeignContext = "svg" | "math" | "html";

export type HtmlContext = {
	// should we inject scramjet scripts at the top of the document?
	loadScripts: boolean;
	// did the document come from the service worker, or from document.write/innerHTML?
	inline: boolean;
	// for worker originating documents, the source URL, otherwise the url of the page that triggered the rewrite
	source: string;
	// for api originating documents, the name of the api that triggered the rewrite
	apisource?: string;
	// response headers for worker originating documents
	headers?: RawHeaders;
	foreignContext?: ForeignContext;
	history?: TrackedHistoryState[];
};

const renderOptions = {
	encodeEntities: "utf8" as const,
	decodeEntities: false,
};
function serializeHtmlNode(node: ChildNode) {
	return render(node, renderOptions);
}

function isElementNode(node: ChildNode): node is Element {
	return (
		node.type === ElementType.Tag ||
		node.type === ElementType.Script ||
		node.type === ElementType.Style
	);
}

export class IncrementalHtmlRewriter {
	private readonly handler: DomHandler;
	private readonly parser: Parser;
	private readonly completedElements = new WeakSet<Element>();
	private readonly emittedLengths = new WeakMap<ChildNode, number>();
	private readonly rewrittenNodes = new WeakMap<ChildNode, string>();
	private ended = false;

	constructor(
		private readonly context: ScramjetContext,
		private readonly meta: URLMeta,
		private readonly htmlcontext: HtmlContext
	) {
		this.handler = new DomHandler(undefined, undefined, (element) => {
			this.completedElements.add(element);
		});
		this.parser = new Parser(this.handler, {
			startingForeignContext: htmlcontext.foreignContext,
		});
	}

	write(html: string) {
		if (this.ended) {
			throw new Error("IncrementalHtmlRewriter stream already ended");
		}

		this.parser.write(html);

		return this.flush();
	}

	end(html = "") {
		if (this.ended) {
			return "";
		}

		if (html) {
			this.parser.write(html);
		}

		this.parser.end();
		this.ended = true;

		return this.flush();
	}

	private flush() {
		let output = "";

		for (const node of this.handler.root.childNodes) {
			const rewritten = this.getAvailableOutput(node);
			if (rewritten === null) {
				break;
			}

			const emittedLength = this.emittedLengths.get(node) ?? 0;
			if (rewritten.length > emittedLength) {
				output += rewritten.slice(emittedLength);
				this.emittedLengths.set(node, rewritten.length);
			}
		}

		return output;
	}

	private getAvailableOutput(node: ChildNode) {
		if (!isElementNode(node)) {
			return serializeHtmlNode(node);
		}

		if (!this.completedElements.has(node)) {
			return null;
		}

		let rewritten = this.rewrittenNodes.get(node);
		if (rewritten === undefined) {
			rewritten = rewriteHtmlInner(
				node,
				this.context,
				this.meta,
				this.htmlcontext
			);
			this.rewrittenNodes.set(node, rewritten);
		}

		return rewritten;
	}
}

function rewriteHtmlInner(
	html: string | ChildNode,
	context: ScramjetContext,
	meta: URLMeta,
	htmlcontext: HtmlContext
) {
	if (typeof html !== "string") {
		html = serializeHtmlNode(html);
	}

	const handler = new DomHandler((err, dom) => dom);
	const parser = new Parser(handler, {
		startingForeignContext: htmlcontext.foreignContext,
	});

	parser.write(html);
	parser.end();
	Tap.dispatch(
		context.hooks!.rewriter.html.pre,
		{
			handler,
			meta,
			htmlcontext,
			origHtml: html,
		},
		undefined
	);
	traverseParsedHtml(handler.root, context, meta);

	let htmlRoot: Element | undefined;
	let headElement: Element | undefined;
	let bodyElement: Element | undefined;

	function detectQuirks() {
		for (const child of handler.root.childNodes) {
			if (
				child.type === ElementType.Directive ||
				child.type === ElementType.Comment ||
				child.type === ElementType.Text
			) {
				continue;
			}

			if (child.type === ElementType.Tag && child.name === "html") {
				htmlRoot = child as Element;
			} else {
				// there's a child of the root that isn't an html element or a doctype/comment/text
				return true;
			}
		}

		if (!htmlRoot) return true; // no html tag or it's somewhere else other than first child

		for (const child of htmlRoot.childNodes) {
			if (
				child.type === ElementType.Directive ||
				child.type === ElementType.Comment ||
				child.type === ElementType.Text
			) {
				continue;
			}

			if (child.type === ElementType.Tag && child.name === "head") {
				if (bodyElement) {
					// head comes after body
					return true;
				}
				headElement = child as Element;
			} else if (child.type === ElementType.Tag && child.name === "body") {
				bodyElement = child as Element;
			} else {
				// there's a child of html that isn't head or body
				// fine if head already exists, bad if it doesn't
				if (!headElement) {
					return true;
				}
			}

			return false;
		}
	}

	const isQuirky = detectQuirks();

	if (htmlcontext.loadScripts) {
		const script = (src: string) =>
			new Element("script", { src, "scramjet-injected": "true" });
		const injectScripts = context.interface.getInjectScripts(
			meta,
			handler,
			htmlcontext,
			script
		);

		if (isQuirky) {
			dbg.warn(
				`detected quirky document structure parsing @ ${meta.origin.href}!`
			);
			// there's weird stuff going on with the document that could result in page scripts being loaded before our inject scripts
			// so inject them at position 0
			handler.root.children.unshift(...injectScripts);
		} else {
			if (!headElement) {
				headElement = new Element("head", {}, []);
				htmlRoot.children.unshift(headElement);
			}

			headElement.children.unshift(...injectScripts);
		}
	}

	const props: typeof context.hooks.rewriter.html.post.props = {};
	Tap.dispatch(
		context.hooks!.rewriter.html.post,
		{
			handler,
			meta,
			htmlcontext,
			origHtml: html,
		},
		props
	);

	if (props.setRawHtml !== undefined) {
		return props.setRawHtml;
	}

	return render(handler.root, renderOptions);
}

export function rewriteHtml(
	html: string,
	context: ScramjetContext,
	meta: URLMeta,
	htmlcontext: HtmlContext
) {
	const before = Performance_now();
	const ret = rewriteHtmlInner(html, context, meta, htmlcontext);
	if (flagEnabled("rewriterLogs", context, meta.base)) {
		dbg.time(meta, before, "html rewrite");
	}

	return ret;
}

// type ParseState = {
// 	base: string;
// 	origin?: URL;
// };

export function unrewriteHtml(html: string, foreignContext?: ForeignContext) {
	const handler = new DomHandler((err, dom) => dom);
	const parser = new Parser(handler, {
		startingForeignContext: foreignContext,
	});

	parser.write(html);
	parser.end();

	function traverse(node: ChildNode) {
		if ("attribs" in node) {
			for (const key in node.attribs) {
				if (key == "scramjet-attr-script-source-src") {
					if (node.children[0] && "data" in node.children[0])
						node.children[0].data = atob(node.attribs[key]);
					continue;
				}

				if (key.startsWith("scramjet-attr-")) {
					node.attribs[key.slice("scramjet-attr-".length)] = node.attribs[key];
					delete node.attribs[key];
				}
			}
		}

		if ("childNodes" in node) {
			for (const child of node.childNodes) {
				traverse(child);
			}
		}
	}

	traverse(handler.root);

	return render(handler.root, {
		...renderOptions,
	});
}

// i need to add the attributes in during rewriting

function traverseParsedHtml(
	node: any,
	context: ScramjetContext,
	meta: URLMeta
) {
	if (node.name === "base" && node.attribs.href !== undefined) {
		meta.base = new _URL(node.attribs.href, meta.origin);
	}

	if (node.attribs) {
		for (const rule of htmlRules) {
			for (const attr in rule) {
				const sel = rule[attr.toLowerCase()];
				if (typeof sel === "function") continue;

				if (sel === "*" || sel.includes(node.name)) {
					if (node.attribs[attr] !== undefined) {
						const value = node.attribs[attr];
						const v = rule.fn(value, context, meta, node.attribs);

						if (v === null) delete node.attribs[attr];
						else {
							node.attribs[attr] = v;
						}
						node.attribs[`scramjet-attr-${attr}`] = value;
					}
				}
			}
		}
		for (const [attr, value] of Object_entries(node.attribs)) {
			if (eventAttributes.includes(attr)) {
				node.attribs[`scramjet-attr-${attr}`] = value;
				node.attribs[attr] = rewriteJs(
					value as string,
					`(inline ${attr} on element)`,
					context,
					meta
				);
			}
		}
	}

	if (node.name === "style" && node.children[0] !== undefined)
		node.children[0].data = rewriteCss(node.children[0].data, context, meta);

	if (
		node.name === "script" &&
		node.attribs.type?.toLowerCase() === "importmap" &&
		node.children[0] !== undefined
	) {
		const json = node.children[0].data;
		try {
			const map = JSON_parse(json);
			if (map.imports) {
				for (const key in map.imports) {
					let url = map.imports[key];
					if (typeof url === "string") {
						url = rewriteUrl(url, context, meta, { isModule: true });
						map.imports[key] = url;
					}
				}
			}

			node.children[0].data = JSON_stringify(map);
		} catch (e) {
			dbg.error("Failed to parse importmap JSON:", e);
		}
	}
	if (
		node.name === "script" &&
		node.attribs &&
		node.children[0] !== undefined
	) {
		const scriptBlockType = getScriptBlockTypeString(
			"type" in node.attribs ? node.attribs.type : undefined,
			"language" in node.attribs ? node.attribs.language : undefined,
			"type" in node.attribs,
			"language" in node.attribs
		);
		if (isScriptType(scriptBlockType)) {
			let js = node.children[0].data;
			const module = isModuleScriptType(scriptBlockType);
			node.attribs["scramjet-attr-script-source-src"] = bytesToBase64(
				TextEncoder_encode(js)
			);
			const htmlcomment = /<!--[\s\S]*?-->/g;
			js = js.replace(htmlcomment, "");
			node.children[0].data = rewriteJs(
				js,
				"(inline script element)",
				context,
				meta,
				module
			);
		}
	}

	if (node.name === "meta" && node.attribs["http-equiv"] !== undefined) {
		if (
			node.attribs["http-equiv"].toLowerCase() === "content-security-policy"
		) {
			// just delete it. this needs to be emulated eventually but like
			node = new Comment(node.attribs.content);
		} else if (node.attribs["http-equiv"].toLowerCase() === "refresh") {
			const refresh = parseDeclarativeRefresh(node.attribs.content || "");
			if (refresh && refresh.url !== null && refresh.url.length > 0) {
				const rewritten = rewriteUrl(refresh.url.trim(), context, meta);
				node.attribs.content =
					node.attribs.content.slice(0, refresh.urlStart) +
					rewritten +
					node.attribs.content.slice(refresh.urlEnd);
			}
		}
	}

	if (node.childNodes) {
		for (const childNode in node.childNodes) {
			node.childNodes[childNode] = traverseParsedHtml(
				node.childNodes[childNode],
				context,
				meta
			);
		}
	}

	return node;
}

export function rewriteSrcset(
	srcset: string,
	context: ScramjetContext,
	meta: URLMeta
) {
	const sources = srcset.split(/ .*,/).map((src) => src.trim());
	const rewrittenSources = sources.map((source) => {
		// Split into URLs and descriptors (if any)
		// e.g. url0, url1 1.5x, url2 2x
		const [url, ...descriptors] = source.split(/\s+/);

		// Rewrite the URLs and keep the descriptors (if any)
		const rewrittenUrl = rewriteUrl(url.trim(), context, meta);

		return descriptors.length > 0
			? `${rewrittenUrl} ${descriptors.join(" ")}`
			: rewrittenUrl;
	});

	return rewrittenSources.join(", ");
}

// function base64ToBytes(base64) {
// 	const binString = atob(base64);

// 	return Uint8Array.from(binString, (m) => m.codePointAt(0));
// }

const eventAttributes = [
	"onbeforexrselect",
	"onabort",
	"onbeforeinput",
	"onbeforematch",
	"onbeforetoggle",
	"onblur",
	"oncancel",
	"oncanplay",
	"oncanplaythrough",
	"onchange",
	"onclick",
	"onclose",
	"oncontentvisibilityautostatechange",
	"oncontextlost",
	"oncontextmenu",
	"oncontextrestored",
	"oncuechange",
	"ondblclick",
	"ondrag",
	"ondragend",
	"ondragenter",
	"ondragleave",
	"ondragover",
	"ondragstart",
	"ondrop",
	"ondurationchange",
	"onemptied",
	"onended",
	"onerror",
	"onfocus",
	"onformdata",
	"oninput",
	"oninvalid",
	"onkeydown",
	"onkeypress",
	"onkeyup",
	"onload",
	"onloadeddata",
	"onloadedmetadata",
	"onloadstart",
	"onmousedown",
	"onmouseenter",
	"onmouseleave",
	"onmousemove",
	"onmouseout",
	"onmouseover",
	"onmouseup",
	"onmousewheel",
	"onpause",
	"onplay",
	"onplaying",
	"onprogress",
	"onratechange",
	"onreset",
	"onresize",
	"onscroll",
	"onsecuritypolicyviolation",
	"onseeked",
	"onseeking",
	"onselect",
	"onslotchange",
	"onstalled",
	"onsubmit",
	"onsuspend",
	"ontimeupdate",
	"ontoggle",
	"onvolumechange",
	"onwaiting",
	"onwebkitanimationend",
	"onwebkitanimationiteration",
	"onwebkitanimationstart",
	"onwebkittransitionend",
	"onwheel",
	"onauxclick",
	"ongotpointercapture",
	"onlostpointercapture",
	"onpointerdown",
	"onpointermove",
	"onpointerrawupdate",
	"onpointerup",
	"onpointercancel",
	"onpointerover",
	"onpointerout",
	"onpointerenter",
	"onpointerleave",
	"onselectstart",
	"onselectionchange",
	"onanimationend",
	"onanimationiteration",
	"onanimationstart",
	"ontransitionrun",
	"ontransitionstart",
	"ontransitionend",
	"ontransitioncancel",
	"oncopy",
	"oncut",
	"onpaste",
	"onscrollend",
	"onscrollsnapchange",
	"onscrollsnapchanging",
];

// ---------------------------------------------------------------------------
// Streaming HTML rewriter
//
// A SAX-based rewriter that mirrors the semantics of `rewriteHtml` (parser ->
// attribute rewrite -> dom-serializer render) but emits output incrementally,
// holding back only what it must: the document head (until inject script
// placement is known) and the open tags of `<script>`/`<style>` elements and
// foreign-context elements (whose serialization depends on their children).
// ---------------------------------------------------------------------------

type StreamContext = "html" | "foreign";

const streamSingleTags = new Set([
	"area",
	"base",
	"basefont",
	"br",
	"col",
	"command",
	"embed",
	"frame",
	"hr",
	"img",
	"input",
	"isindex",
	"keygen",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

const streamUnencodedElements = new Set([
	"style",
	"script",
	"xmp",
	"iframe",
	"noembed",
	"noframes",
	"plaintext",
	"noscript",
]);

const streamForeignElements = new Set(["svg", "math"]);

const streamForeignIntegrationPoints = new Set([
	"mi",
	"mo",
	"mn",
	"ms",
	"mtext",
	"annotation-xml",
	"foreignObject",
	"desc",
	"title",
]);

// same data as dom-serializer's foreignNames module, inlined to avoid a
// subpath import under the bundler
const streamForeignElementNames = new Map([
	["altglyph", "altGlyph"],
	["altglyphdef", "altGlyphDef"],
	["altglyphitem", "altGlyphItem"],
	["animatecolor", "animateColor"],
	["animatemotion", "animateMotion"],
	["animatetransform", "animateTransform"],
	["clippath", "clipPath"],
	["feblend", "feBlend"],
	["fecolormatrix", "feColorMatrix"],
	["fecomponenttransfer", "feComponentTransfer"],
	["fecomposite", "feComposite"],
	["feconvolvematrix", "feConvolveMatrix"],
	["fediffuselighting", "feDiffuseLighting"],
	["fedisplacementmap", "feDisplacementMap"],
	["fedistantlight", "feDistantLight"],
	["fedropshadow", "feDropShadow"],
	["feflood", "feFlood"],
	["fefunca", "feFuncA"],
	["fefuncb", "feFuncB"],
	["fefuncg", "feFuncG"],
	["fefuncr", "feFuncR"],
	["fegaussianblur", "feGaussianBlur"],
	["feimage", "feImage"],
	["femerge", "feMerge"],
	["femergenode", "feMergeNode"],
	["femorphology", "feMorphology"],
	["feoffset", "feOffset"],
	["fepointlight", "fePointLight"],
	["fespecularlighting", "feSpecularLighting"],
	["fespotlight", "feSpotLight"],
	["fetile", "feTile"],
	["feturbulence", "feTurbulence"],
	["foreignobject", "foreignObject"],
	["glyphref", "glyphRef"],
	["lineargradient", "linearGradient"],
	["radialgradient", "radialGradient"],
	["textpath", "textPath"],
]);

const streamForeignAttributeNames = new Map([
	["definitionurl", "definitionURL"],
	["attributename", "attributeName"],
	["attributetype", "attributeType"],
	["basefrequency", "baseFrequency"],
	["baseprofile", "baseProfile"],
	["calcmode", "calcMode"],
	["clippathunits", "clipPathUnits"],
	["diffuseconstant", "diffuseConstant"],
	["edgemode", "edgeMode"],
	["filterunits", "filterUnits"],
	["glyphref", "glyphRef"],
	["gradienttransform", "gradientTransform"],
	["gradientunits", "gradientUnits"],
	["kernelmatrix", "kernelMatrix"],
	["kernelunitlength", "kernelUnitLength"],
	["keypoints", "keyPoints"],
	["keysplines", "keySplines"],
	["keytimes", "keyTimes"],
	["lengthadjust", "lengthAdjust"],
	["limitingconeangle", "limitingConeAngle"],
	["markerheight", "markerHeight"],
	["markerunits", "markerUnits"],
	["markerwidth", "markerWidth"],
	["maskcontentunits", "maskContentUnits"],
	["maskunits", "maskUnits"],
	["numoctaves", "numOctaves"],
	["pathlength", "pathLength"],
	["patterncontentunits", "patternContentUnits"],
	["patterntransform", "patternTransform"],
	["patternunits", "patternUnits"],
	["pointsatx", "pointsAtX"],
	["pointsaty", "pointsAtY"],
	["pointsatz", "pointsAtZ"],
	["preservealpha", "preserveAlpha"],
	["preserveaspectratio", "preserveAspectRatio"],
	["primitiveunits", "primitiveUnits"],
	["refx", "refX"],
	["refy", "refY"],
	["repeatcount", "repeatCount"],
	["repeatdur", "repeatDur"],
	["requiredextensions", "requiredExtensions"],
	["requiredfeatures", "requiredFeatures"],
	["specularconstant", "specularConstant"],
	["specularexponent", "specularExponent"],
	["spreadmethod", "spreadMethod"],
	["startoffset", "startOffset"],
	["stddeviation", "stdDeviation"],
	["stitchtiles", "stitchTiles"],
	["surfacescale", "surfaceScale"],
	["systemlanguage", "systemLanguage"],
	["tablevalues", "tableValues"],
	["targetx", "targetX"],
	["targety", "targetY"],
	["textlength", "textLength"],
	["viewbox", "viewBox"],
	["viewtarget", "viewTarget"],
	["xchannelselector", "xChannelSelector"],
	["ychannelselector", "yChannelSelector"],
	["zoomandpan", "zoomAndPan"],
]);

// identical to the escape helpers in entities' escape.js
const streamEscapeTextMap: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	"\u00A0": "&nbsp;",
};
const streamEscapeAttributeMap: Record<string, string> = {
	'"': "&quot;",
	"&": "&amp;",
	"\u00A0": "&nbsp;",
};
const streamEncodeXmlMap: Record<string, string> = {
	'"': "&quot;",
	"&": "&amp;",
	"'": "&apos;",
	"<": "&lt;",
	">": "&gt;",
};

function streamEscapeText(data: string) {
	return data.replace(/[&<>\u00A0]/g, (c) => streamEscapeTextMap[c]);
}

function streamEscapeAttribute(data: string) {
	return data.replace(/["&\u00A0]/g, (c) => streamEscapeAttributeMap[c]);
}

function streamEncodeXml(data: string) {
	return data.replace(/["&'<>]/g, (c) => streamEncodeXmlMap[c]);
}

function streamFormatAttributes(
	attribs: Record<string, string>,
	foreign: boolean
) {
	return Object_keys(attribs)
		.map((key) => {
			const value = attribs[key] ?? "";
			if (foreign) {
				key = streamForeignAttributeNames.get(key) ?? key;
			}
			if (!foreign && value === "") {
				return key;
			}
			return `${key}="${foreign ? streamEncodeXml(value) : streamEscapeAttribute(value)}"`;
		})
		.join(" ");
}

type StreamElement = {
	name: string;
	fixedName: string;
	ctx: StreamContext;
	childrenCtx: StreamContext;
	attribs: Record<string, string>;
	state: "open" | "pending" | "script" | "csp";
	rawText: string;
	cspContent: string | undefined;
	hasChildren: boolean;
	injectAfter: string | null;
};

export class StreamingHtmlRewriter {
	private readonly parser: Parser;
	private readonly stack: StreamElement[] = [];
	private readonly sink: (chunk: string) => void;

	private buffer = "";
	private buffering: boolean;

	private firstElementSeen = false;
	private firstElementIsHtml = false;
	private htmlChildSeen = false;
	private htmlTagEnd = -1;
	private pendingSynth = false;
	private headInjects: string | null = null;
	private injectScriptsString = "";
	private ended = false;

	constructor(
		private readonly context: ScramjetContext,
		private readonly meta: URLMeta,
		private readonly htmlcontext: HtmlContext,
		sink: (chunk: string) => void
	) {
		this.sink = sink;
		this.buffering = htmlcontext.loadScripts;
		this.parser = new Parser(this, {
			startingForeignContext: htmlcontext.foreignContext,
		});
	}

	write(html: string) {
		if (this.ended) {
			throw new Error("StreamingHtmlRewriter stream already ended");
		}

		this.parser.write(html);
	}

	end(html = "") {
		if (this.ended) {
			return;
		}

		if (html) {
			this.parser.write(html);
		}

		this.parser.end();
		this.ended = true;
	}

	// -- parser callbacks ------------------------------------------------------

	onparserinit() {}

	onreset() {
		this.stack.length = 0;
	}

	onerror(error: Error) {
		try {
			(console as any).log("[stream-dbg] REWRITER-ERROR", error?.message, error?.stack);
		} catch {}
		throw error;
	}

	onopentagname() {}

	onattribute() {}

	oncdatastart() {}

	oncdataend() {}

	oncommentend() {}

	onopentag(name: string, attribs: Record<string, string>, isImplied: boolean) {
		// inject script placement decision. the document is "quirky" when a
		// root-level element isn't <html> or <html>'s first element child
		// isn't <head>/<body>; in that case injects go at position 0,
		// otherwise at the top of <head> (synthesizing one if needed).
		// note: like the buffered path, root-level elements appearing after
		// </html> would revoke the decision in theory, but that's
		// pathological markup that can't be replayed in a stream
		if (this.buffering) {
			const parent = this.stack[0];
			if (!this.firstElementSeen) {
				this.firstElementSeen = true;
				if (name === "html") {
					this.firstElementIsHtml = true;
				} else {
					this.flushInjectDecision("quirky");
				}
			} else if (this.firstElementIsHtml && !parent) {
				// another root-level element after </html>: detectQuirks
				// would rescan the tree, so re-decide here
				if (name === "html") {
					this.pendingSynth = true;
				} else {
					this.flushInjectDecision("quirky");
				}
			} else if (
				this.firstElementIsHtml &&
				!this.htmlChildSeen &&
				parent?.name === "html" &&
				name !== "html"
			) {
				this.htmlChildSeen = true;
				if (name === "head") {
					this.flushInjectDecision("head");
				} else if (name === "body") {
					this.flushInjectDecision("synth");
				} else {
					this.flushInjectDecision("quirky");
				}
			}
		}

		if (name === "base" && attribs.href !== undefined) {
			this.meta.base = new _URL(attribs.href, this.meta.origin);
		}

		// render context, mirroring dom-serializer's renderTag
		const parent = this.stack[0];
		if (parent?.state === "pending") {
			// tag completion depends on whether the element has children
			parent.state = "open";
			parent.hasChildren = true;
			this.emit(">");
		}
		let ctx: StreamContext = parent ? parent.childrenCtx : "html";
		if (
			ctx === "foreign" &&
			parent &&
			streamForeignIntegrationPoints.has(parent.fixedName)
		) {
			ctx = "html";
		}
		if (ctx === "html" && streamForeignElements.has(name)) {
			ctx = "foreign";
		}
		const fixedName =
			ctx === "foreign"
				? (streamForeignElementNames.get(name) ?? name)
				: name;

		// attribute rewriting, identical to traverseParsedHtml
		for (const rule of htmlRules) {
			for (const attr in rule) {
				const sel = rule[attr.toLowerCase()];
				if (typeof sel === "function") continue;

				if (sel === "*" || sel.includes(name)) {
					if (attribs[attr] !== undefined) {
						const value = attribs[attr];
						const v = rule.fn(value, this.context, this.meta, attribs);
						if (v === null) delete attribs[attr];
						else {
							attribs[attr] = v;
						}
						attribs[`scramjet-attr-${attr}`] = value;
					}
				}
			}
		}
		for (const [attr, value] of Object_entries(attribs)) {
			if (eventAttributes.includes(attr)) {
				attribs[`scramjet-attr-${attr}`] = value;
				attribs[attr] = rewriteJs(
					value as string,
					`(inline ${attr} on element)`,
					this.context,
					this.meta
				) as string;
			}
		}

		const isCspMeta =
			name === "meta" &&
			attribs["http-equiv"] !== undefined &&
			attribs["http-equiv"].toLowerCase() === "content-security-policy";
		let cspContent: string | undefined;
		if (isCspMeta) {
			// same as rewriteHtmlInner: replaced with a comment
			cspContent = attribs.content;
		} else if (
			name === "meta" &&
			attribs["http-equiv"] !== undefined &&
			attribs["http-equiv"].toLowerCase() === "refresh"
		) {
			const refresh = parseDeclarativeRefresh(attribs.content || "");
			if (refresh && refresh.url !== null && refresh.url.length > 0) {
				const rewritten = rewriteUrl(
					refresh.url.trim(),
					this.context,
					this.meta
				);
				attribs.content =
					attribs.content.slice(0, refresh.urlStart) +
					rewritten +
					attribs.content.slice(refresh.urlEnd);
			}
		}

		const isRawText = name === "script" || name === "style";
		const element: StreamElement = {
			name,
			fixedName,
			ctx,
			childrenCtx: ctx,
			attribs,
			state: isRawText
				? "script"
				: isCspMeta
					? "csp"
					: ctx === "foreign"
						? "pending"
						: "open",
			rawText: "",
			cspContent,
			hasChildren: false,
			injectAfter: this.headInjects,
		};
		this.headInjects = null;
		this.stack.unshift(element);

		if (element.state === "open") {
			const attrStr = streamFormatAttributes(
				attribs,
				ctx === "foreign"
			);
			this.emit(
				`<${fixedName}${attrStr ? " " + attrStr : ""}>`
			);
		} else if (element.state === "pending") {
			// foreign context: completion (`>` or `/>`) depends on children
			const attrStr = streamFormatAttributes(
				attribs,
				ctx === "foreign"
			);
			this.emit(`<${fixedName}${attrStr ? " " + attrStr : ""}`);
		} else if (element.state === "script") {
			// attrs are formatted when the tag is completed, since the
			// script source backup attribute is added at close time
			this.emit(`<${fixedName}`);
		}

		if (element.injectAfter !== null) {
			this.emit(element.injectAfter);
			element.injectAfter = null;
		}

		if (name === "html" && this.buffering) {
			this.htmlTagEnd = this.buffer.length;
		}
	}

	ontext(data: string) {
		const top = this.stack[0];
		if (!top) {
			this.emit(streamEscapeText(data));
			return;
		}

		top.hasChildren = true;

		if (top.state === "script") {
			top.rawText += data;
			return;
		}
		if (top.state === "csp") {
			return;
		}
		if (top.state === "pending") {
			top.state = "open";
			this.emit(">");
		}

		this.emit(this.escapeStreamText(data, top));
	}

	oncomment(data: string) {
		const top = this.stack[0];
		if (top) {
			top.hasChildren = true;
			if (top.state === "pending") {
				top.state = "open";
				this.emit(">");
			}
		}

		this.emit(`<!--${data}-->`);
	}

	onprocessinginstruction(name: string, data: string) {
		const top = this.stack[0];
		if (top) {
			top.hasChildren = true;
			if (top.state === "pending") {
				top.state = "open";
				this.emit(">");
			}
		}

		this.emit(`<${data}>`);
	}

	onclosetag(name: string, isImplied: boolean) {
		if (
			this.buffering &&
			this.firstElementIsHtml &&
			!this.htmlChildSeen &&
			name === "html"
		) {
			// <html> closed with no element children: not quirky, defer the
			// synthesized head until the next root-level element or the end,
			// since a later <html> would become the html root instead
			this.pendingSynth = true;
		}

		const idx = this.stack.findIndex((e) => e.name === name);
		if (idx === -1) {
			return;
		}

		for (let i = 0; i <= idx; i++) {
			this.emitClose(this.stack.shift()!);
		}
	}

	onend() {
		if (this.buffering) {
			if (this.pendingSynth) {
				// a lone <html> (or several) with no element children
				this.flushInjectDecision("synth");
			} else {
				// no elements seen at all (empty document, doctype only, ...)
				this.flushInjectDecision("quirky");
			}
		}
	}

	// -- internals -------------------------------------------------------------

	private emit(chunk: string) {
		if (chunk === "") {
			return;
		}
		if (this.buffering) {
			this.buffer += chunk;
		} else {
			this.sink(chunk);
		}
	}

	private escapeStreamText(data: string, parent: StreamElement) {
		if (parent.childrenCtx === "foreign") {
			return streamEncodeXml(data);
		}
		if (streamUnencodedElements.has(parent.fixedName)) {
			return data;
		}
		return streamEscapeText(data);
	}

	private getInjectScriptsString() {
		if (this.injectScriptsString === "") {
			const script = (src: string) =>
				new Element("script", { src, "scramjet-injected": "true" });
			const injectScripts = this.context.interface.getInjectScripts(
				this.meta,
				undefined as unknown as DomHandler,
				this.htmlcontext,
				script
			);
			this.injectScriptsString = injectScripts
				.map((element) => render(element, renderOptions))
				.join("");
		}

		return this.injectScriptsString;
	}

	private flushInjectDecision(kind: "quirky" | "head" | "synth") {
		const injects = this.getInjectScriptsString();
		if (kind === "quirky") {
			this.sink(injects);
			this.sink(this.buffer);
		} else if (kind === "head") {
			// injects are emitted right after the <head> open tag
			this.sink(this.buffer);
			this.headInjects = injects;
		} else {
			// synthesize <head> with the injects right after the <html> open tag
			if (this.htmlTagEnd >= 0 && this.htmlTagEnd <= this.buffer.length) {
				this.sink(this.buffer.slice(0, this.htmlTagEnd));
				this.sink(`<head>${injects}</head>`);
				this.sink(this.buffer.slice(this.htmlTagEnd));
			} else {
				this.sink(this.buffer);
				this.sink(`<head>${injects}</head>`);
			}
		}

		this.buffer = "";
		this.buffering = false;
	}

	private emitClose(element: StreamElement) {
		if (element.state === "csp") {
			this.emit(`<!--${element.cspContent}-->`);
			return;
		}

		if (element.state === "pending") {
			// foreign-context element with no children: self-close
			this.emit("/>");
			return;
		}

		if (element.state === "script") {
			let content = "";
			if (element.hasChildren) {
				content = element.rawText;
				if (element.name === "script") {
					const typeAttr = element.attribs["type"];
					if (typeAttr?.toLowerCase() === "importmap") {
						try {
							const map = JSON_parse(content);
							if (map.imports) {
								for (const key in map.imports) {
									let url = map.imports[key];
									if (typeof url === "string") {
										url = rewriteUrl(url, this.context, this.meta, {
											isModule: true,
										});
										map.imports[key] = url;
									}
								}
							}
							content = JSON_stringify(map);
						} catch (e) {
							dbg.error("Failed to parse importmap JSON:", e);
						}
					} else {
						const scriptBlockType = getScriptBlockTypeString(
							"type" in element.attribs
								? element.attribs.type
								: undefined,
							"language" in element.attribs
								? element.attribs.language
								: undefined,
							"type" in element.attribs,
							"language" in element.attribs
						);
						if (isScriptType(scriptBlockType)) {
							let js = content;
							const module = isModuleScriptType(scriptBlockType);
							element.attribs[
								"scramjet-attr-script-source-src"
							] = bytesToBase64(TextEncoder_encode(js));
							const htmlcomment = /<!--[\s\S]*?-->/g;
							js = js.replace(htmlcomment, "");
							content = rewriteJs(
								js,
								"(inline script element)",
								this.context,
								this.meta,
								module
							) as string;
						}
					}
				} else {
					// style
					content = rewriteCss(content, this.context, this.meta);
				}
			}

			const attrStr = streamFormatAttributes(
				element.attribs,
				element.ctx === "foreign"
			);
			if (element.ctx === "foreign" && !element.hasChildren) {
				this.emit(`${attrStr ? " " + attrStr : ""}/>`);
				return;
			}
			this.emit(`${attrStr ? " " + attrStr : ""}>`);
			if (element.hasChildren) {
				this.emit(
					element.childrenCtx === "foreign"
						? streamEncodeXml(content)
						: content
				);
			}
			this.emit(`</${element.fixedName}>`);
			return;
		}

		// plain open element
		if (element.ctx === "foreign" || !streamSingleTags.has(element.name)) {
			this.emit(`</${element.fixedName}>`);
		}
	}
}
