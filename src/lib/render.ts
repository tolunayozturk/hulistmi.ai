import {
  findElements,
  type HtmlElement,
  type HtmlNode,
  parseHtml,
  textContent,
} from "./html";
import { LABELS } from "./labels";
import type { Language } from "./language";
import { HOSTED_ORIGIN, selfHostedNote } from "./origin";
import type { HarmonyDocumentValue } from "./types";
import { generateHuaweiDocUrl } from "./url";

const INLINE_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "br",
  "code",
  "em",
  "i",
  "img",
  "kbd",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "u",
]);

const BLOCK_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "ul",
  "ol",
  "table",
  "pre",
  "div",
  "section",
  "article",
]);

export function htmlToMarkdown(html: string): string {
  return renderNodes(parseHtml(html))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function renderNodes(nodes: HtmlNode[]): string {
  return joinBlocks(nodes.map(renderBlock));
}

function joinBlocks(blocks: string[]): string {
  return blocks.filter(Boolean).join("\n\n");
}

function renderBlock(node: HtmlNode): string {
  if (typeof node === "string") return normalizeText(node);

  switch (node.name) {
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6": {
      const depth = Number(node.name.slice(1));
      // Strip [hX] artifacts from headings
      const text = inlineText(node.children).replace(/\[h[1-6]\]/gi, "");
      return `${"#".repeat(depth)} ${text}`;
    }
    case "p":
      return inlineText(node.children);
    case "pre": {
      const language =
        node.attribs.class?.match(
          /\b(ts|json|html|xml|bash|sh|css|js|java|python|cpp|kotlin|swift|go|rust|ruby)\b/,
        )?.[1] ?? "";
      return `\`\`\`${language}\n${textContent(node).trim()}\n\`\`\``;
    }
    case "dl":
      return renderDefinitionList(node);
    case "ul":
    case "ol":
      return renderList(node);
    case "table":
      return renderTable(node);
    case "br":
      return "\n";
    case "hr":
      return "---";
    case "blockquote":
      return renderNodes(node.children)
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
    case "div":
    case "section":
    case "article":
    case "main":
    case "body":
    case "thead":
    case "tbody":
    case "tfoot":
    // span is often used for image wrappers or styling — recurse
    case "span":
      return renderNodes(node.children);
    case "code":
    case "strong":
    case "em":
    case "i":
    case "sup":
    case "sub":
      return inlineNode(node);
    default:
      return hasBlockChildren(node)
        ? renderNodes(node.children)
        : inlineText(node.children);
  }
}

function isElement(node: HtmlNode, ...names: string[]): node is HtmlElement {
  return typeof node !== "string" && names.includes(node.name);
}

function renderList(list: HtmlElement): string {
  return list.children
    .filter((child) => isElement(child, "li"))
    .map((item, index) => {
      const marker = list.name === "ol" ? `${index + 1}.` : "-";
      // Inline children (text, <strong>, <code>, <a>) belong on the marker line;
      // only genuine blocks like <pre> or <table> become their own paragraph.
      // Rendering everything through renderNodes joined each of them with a
      // blank line, which split one sentence across four blocks and dropped the
      // backticks around <code>, since renderBlock had no code case.
      const [first = "", ...rest] = renderItemBlocks(
        item.children.filter((child) => !isElement(child, "ul", "ol")),
      );
      const text = [first, ...rest.map(indent)].join("\n\n");
      const nested = item.children
        .filter((child) => isElement(child, "ul", "ol"))
        .map((child) =>
          renderList(child)
            .split("\n")
            .map((line) => `  ${line}`)
            .join("\n"),
        )
        .join("\n");
      return nested ? `${marker} ${text}\n${nested}` : `${marker} ${text}`;
    })
    .join("\n");
}

function isInlineNode(node: HtmlNode): boolean {
  if (typeof node === "string") return true;
  // A <span> wrapping real blocks is a block in disguise.
  if (node.name === "span" && hasBlockChildren(node)) return false;
  return INLINE_TAGS.has(node.name);
}

// Group an <li>'s children into rendered blocks, keeping runs of inline nodes
// together so a sentence stays a sentence.
function renderItemBlocks(children: HtmlNode[]): string[] {
  const blocks: string[] = [];
  let run: HtmlNode[] = [];
  const flush = () => {
    const text = inlineText(run);
    if (text) blocks.push(text);
    run = [];
  };
  for (const child of children) {
    if (isInlineNode(child)) {
      run.push(child);
      continue;
    }
    flush();
    const block = renderBlock(child).trim();
    if (block) blocks.push(block);
  }
  flush();
  return blocks;
}

function indent(block: string): string {
  return block
    .split("\n")
    .map((line) => (line ? `  ${line}` : line))
    .join("\n");
}

// Markdown has no definition list, so a term and its definition are rendered as a
// bold line and a paragraph. Rendering the <dl>'s children as one run concatenated
// them into "TermDefinition text".
function renderDefinitionList(list: HtmlElement): string {
  return joinBlocks(
    list.children
      .filter((child) => isElement(child, "dt", "dd"))
      .map((child) => {
        const text = renderItemBlocks(child.children).join("\n\n");
        return text && child.name === "dt" ? `**${text}**` : text;
      }),
  );
}

function renderTable(table: HtmlElement): string {
  const rows = findElements(table.children, "tr")
    .map((row) =>
      row.children
        .filter((cell) => isElement(cell, "th", "td"))
        .map((cell) => inlineText(cell.children).replace(/\|/g, "\\|")),
    )
    .filter((cells) => cells.length > 0);
  if (rows.length === 0) return "";

  const columnCount = Math.max(...rows.map((row) => row.length));
  for (const row of rows) while (row.length < columnCount) row.push("");
  const [header, ...body] = rows;
  return [header, header.map(() => "---"), ...body]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n");
}

function inlineText(nodes: HtmlNode[]): string {
  let text = "";
  for (const node of nodes) text += inlineNode(node);
  return normalizeText(text);
}

function inlineNode(node: HtmlNode): string {
  if (typeof node === "string") return node;

  switch (node.name) {
    case "br":
      return "\n";
    case "code":
      return `\`${normalizeText(textContent(node))}\``;
    case "a": {
      const text = inlineText(node.children);
      const href = node.attribs.href;
      return href && text ? `[${text}](${href})` : text;
    }
    case "img": {
      const src = node.attribs.src ?? "";
      // Use a short filename from the URL as alt when none is provided
      const alt =
        (node.attribs.alt ?? node.attribs.title) ||
        (src.split("/").pop()?.split("?")[0] ?? "");
      return `![${alt}](${src})`;
    }
    case "strong":
      return `**${inlineText(node.children)}**`;
    case "em":
    case "i":
      return `*${inlineText(node.children)}*`;
    case "sup":
      return `^{${inlineText(node.children)}}`;
    case "sub":
      return `_{${inlineText(node.children)}}`;
    default:
      return inlineText(node.children);
  }
}

function hasBlockChildren(node: HtmlElement): boolean {
  return node.children.some(
    (child) => typeof child !== "string" && BLOCK_TAGS.has(child.name),
  );
}

// Matches every run of whitespace but a lone space, which is most of them and needs
// no replacing.
function normalizeText(text: string): string {
  return text.replace(/[^\S ]\s*| \s+/g, " ").trim();
}

export function renderDocumentMarkdown(
  value: HarmonyDocumentValue,
  path: string,
  category: string,
  language: Language,
  origin: string | undefined,
): string {
  const title = value.title || LABELS[language].untitled;
  const sourceUrl = generateHuaweiDocUrl(path, language);
  const body = htmlToMarkdown(value.content?.content ?? "");
  // No timestamp in the body: the ETag is a digest of this string, so a clock reading
  // here would change the ETag on every request for an unchanged page and make
  // conditional requests and incremental indexing impossible. The retrieval time is
  // served as the X-Retrieved-At response header instead.
  return `---\ntitle: ${title}\nsource: ${sourceUrl}\ncategory: ${category}\nlanguage: ${language}\n---\n\n# ${title}\n\n${body}\n\n---\n\n${footer(origin)}`;
}

function footer(origin: string | undefined): string {
  const lines = [
    origin
      ? `*Extracted by [hulistmi.ai](${origin}) - Making HarmonyOS docs AI-readable.*`
      : "*Extracted by hulistmi.ai - Making HarmonyOS docs AI-readable.*",
  ];
  const hosted = (url: string) => `[hulistmi.ai](${url})`;
  // Without an origin, as from the CLI, the output comes from no deployment at all.
  const note = origin
    ? selfHostedNote(origin, hosted)
    : `Hosted version: ${hosted(HOSTED_ORIGIN)}`;
  if (note) lines.push(`*${note}*`);
  lines.push(
    "*This is unofficial content. Source documentation belongs to Huawei.*",
  );
  return `${lines.join("\n")}\n`;
}
