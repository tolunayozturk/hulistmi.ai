import type { ChildNode } from "domhandler";
import { decodeHTML, decodeHTMLAttribute } from "entities";
import { parseDocument } from "htmlparser2";

export interface HtmlElement {
  name: string;
  attribs: Record<string, string>;
  children: HtmlNode[];
}
export type HtmlNode = string | HtmlElement;

// The tags the quick parser knows, each with the parents its start tag would
// implicitly close (htmlparser2's rules). Such markup, and any tag not listed, goes
// to htmlparser2.
const P = ["p"];
const CELL_ROW = ["tr", "th", "td"];
const SECTION = ["thead", "tbody"];
const TERM = ["dt", "dd"];
const QUICK_TAGS = new Map<string, readonly string[]>([
  ...["html", "head", "thead", "caption", "a", "abbr", "b", "code", "em"].map(
    (tag) => [tag, []] as const,
  ),
  ...["i", "kbd", "small", "span", "strong", "sub", "sup", "u"].map(
    (tag) => [tag, []] as const,
  ),
  ...["br", "col", "img", "link", "meta"].map((tag) => [tag, []] as const),
  ...["p", "h1", "h2", "h3", "h4", "h5", "h6", "div", "ul", "ol", "dl"].map(
    (tag) => [tag, P] as const,
  ),
  ...["pre", "table", "blockquote", "section", "article", "main", "hr"].map(
    (tag) => [tag, P] as const,
  ),
  ["li", ["li"]],
  ["dt", TERM],
  ["dd", TERM],
  ["tr", CELL_ROW],
  ["th", ["th"]],
  ["td", ["thead", "th", "td"]],
  ["tbody", SECTION],
  ["tfoot", SECTION],
]);
const VOID_TAGS = new Set(["br", "col", "hr", "img", "link", "meta"]);
// The only tags whose attributes the renderer reads.
const TAGS_WITH_ATTRIBUTES = new Set(["a", "img", "pre"]);
const REMOVED_TAGS = new Set([
  "script",
  "style",
  "noscript",
  // Already rendered as the document title by renderDocumentMarkdown
  "h1",
]);

const NO_ATTRIBUTES: Record<string, string> = {};
const TAG =
  /<(?:\/([a-z][a-z0-9]*)\s*|([a-z][a-z0-9]*)((?:\s+[^\s"'<>/=]+(?:="[^"]*")?)*)\s*\/?)>/y;
const ATTRIBUTE = /([^\s"=]+)(?:="([^"]*)")?/g;

/**
 * Parses a page into the nodes to render: the body's children, or the top-level
 * nodes when there is no body, without the elements that never reach the Markdown.
 */
export function parseHtml(html: string): HtmlNode[] {
  return parseQuickly(html) ?? parseLeniently(html);
}

function isRemoved(name: string, attribs: Record<string, string>): boolean {
  return (
    REMOVED_TAGS.has(name) ||
    // Huawei doc ID anchors
    (name === "a" && attribs.name !== undefined)
  );
}

/**
 * Reads well-formed markup, which is all that Huawei has been seen to serve, several
 * times faster than htmlparser2: a page must fit in the Worker's CPU limit. Returns
 * null for anything else, so htmlparser2 alone decides what malformed HTML means.
 */
function parseQuickly(html: string): HtmlNode[] | null {
  const root: HtmlElement = {
    name: "",
    attribs: NO_ATTRIBUTES,
    children: [],
  };
  const stack: HtmlElement[] = [];
  let parent = root;
  let body: HtmlElement | undefined;
  let position = 0;
  while (true) {
    const open = html.indexOf("<", position);
    const end = open === -1 ? html.length : open;
    if (end > position) {
      const text = html.slice(position, end);
      parent.children.push(text.includes("&") ? decodeHTML(text) : text);
    }
    if (open === -1) break;

    TAG.lastIndex = open;
    const tag = TAG.exec(html);
    if (!tag) return null;
    position = TAG.lastIndex;
    const closing = tag[1];
    if (closing !== undefined) {
      if (closing !== parent.name) return null;
      parent = stack.pop() as HtmlElement;
      continue;
    }

    const name = tag[2];
    if (name === "body") {
      if (body || (parent !== root && parent.name !== "html")) return null;
    } else {
      const closes = QUICK_TAGS.get(name);
      if (!closes || closes.includes(parent.name)) return null;
    }
    const element: HtmlElement = {
      name,
      attribs:
        tag[3] && TAGS_WITH_ATTRIBUTES.has(name)
          ? parseAttributes(tag[3])
          : NO_ATTRIBUTES,
      children: [],
    };
    if (name === "body") body = element;
    if (!isRemoved(name, element.attribs)) parent.children.push(element);
    if (!VOID_TAGS.has(name)) {
      stack.push(parent);
      parent = element;
    }
  }
  if (parent !== root) return null;
  return (body ?? root).children;
}

function parseAttributes(source: string): Record<string, string> {
  const attribs: Record<string, string> = {};
  for (const [, rawName, value = ""] of source.matchAll(ATTRIBUTE)) {
    const name = rawName.toLowerCase();
    if (!Object.hasOwn(attribs, name))
      attribs[name] = value.includes("&") ? decodeHTMLAttribute(value) : value;
  }
  return attribs;
}

function parseLeniently(html: string): HtmlNode[] {
  const root: HtmlElement = {
    name: "",
    attribs: NO_ATTRIBUTES,
    children: convertNodes(parseDocument(html).children),
  };
  return (findElement(root, "body") ?? root).children;
}

function convertNodes(nodes: ChildNode[]): HtmlNode[] {
  const converted: HtmlNode[] = [];
  for (const node of nodes) {
    if (node.type === "text") converted.push(node.data);
    else if (node.type === "tag" && !isRemoved(node.name, node.attribs))
      converted.push({
        name: node.name,
        attribs: node.attribs,
        children: convertNodes(node.children),
      });
  }
  return converted;
}

function findElement(
  element: HtmlElement,
  name: string,
): HtmlElement | undefined {
  if (element.name === name) return element;
  for (const child of element.children) {
    if (typeof child === "string") continue;
    const found = findElement(child, name);
    if (found) return found;
  }
  return undefined;
}

export function textContent(node: HtmlNode): string {
  if (typeof node === "string") return node;
  let text = "";
  for (const child of node.children) text += textContent(child);
  return text;
}

export function findElements(
  nodes: HtmlNode[],
  name: string,
  found: HtmlElement[] = [],
): HtmlElement[] {
  for (const node of nodes) {
    if (typeof node === "string") continue;
    if (node.name === name) found.push(node);
    findElements(node.children, name, found);
  }
  return found;
}
