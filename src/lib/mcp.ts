import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { fetchHarmonyOSCatalog, renderCatalogMarkdown } from "./catalog";
import { SUPPORTED_CATALOGS } from "./catalog-name";
import { assertRenderedMarkdownWithinLimit } from "./fetch";
import { fetchAndRenderCatalogPage } from "./generic";
import { DEFAULT_LANGUAGE } from "./language";
import { renderSearchMarkdown, searchHarmonyOSDocs } from "./search";
import { UPSTREAM_CONTRACT } from "./upstream-contract";
import { parseDocsInput, splitDocsPath } from "./url";
import { VERSION } from "./version";

export const MCP_SERVER_INFO = {
  name: "hulistmi.ai",
  version: VERSION,
} as const;

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const languageSchema = z.enum(["en", "cn"]).default(DEFAULT_LANGUAGE);

export const SEARCH_INPUT_SCHEMA = {
  query: z.string().min(1).max(UPSTREAM_CONTRACT.search.maxQueryLength),
  language: languageSchema,
};

export const FETCH_DOC_INPUT_SCHEMA = {
  path: z.string().min(1),
  language: languageSchema,
};

export const FETCH_CATALOG_INPUT_SCHEMA = {
  catalogName: z.enum(SUPPORTED_CATALOGS).default("harmonyos-guides"),
  language: languageSchema,
  depth: z.number().int().min(1).optional(),
};

export const TOOL_DEFINITIONS = {
  searchHarmonyOSDocumentation: {
    description:
      "Search HarmonyOS developer documentation. Pass language=cn for Chinese-language results.",
    http: { path: "/search", query: { q: "query", language: "language" } },
  },
  fetchHarmonyOSDocumentation: {
    description:
      "Fetch a HarmonyOS documentation page as Markdown. Name the page with a Huawei documentation URL, a /consumer/{en|cn}/doc/<catalog>/<path> path, or <catalog>/<path>. A URL or /consumer path sets the language; with <catalog>/<path>, pass language=cn for the Chinese version.",
    http: { path: "/{path}", query: {} },
  },
  fetchHarmonyOSCatalog: {
    description:
      "Fetch a HarmonyOS documentation catalog. Pass language=cn for the Chinese catalog.",
    http: {
      path: "/catalog",
      query: {
        catalogName: "catalogName",
        language: "language",
        depth: "depth",
      },
    },
  },
} as const;

interface Tool {
  title: string;
  inputSchema: z.ZodTypeAny;
  /** Validates the arguments, then returns the Markdown the tool answers with. */
  run(args: unknown, origin: string): Promise<string>;
}

function defineTool<Shape extends z.ZodRawShape>(
  name: ToolName,
  title: string,
  shape: Shape,
  handler: (
    args: z.output<z.ZodObject<Shape>>,
    origin: string,
  ) => Promise<string>,
): Tool {
  const inputSchema = z.object(shape);
  return {
    title,
    inputSchema,
    async run(args, origin) {
      const parsed = inputSchema.safeParse(args);
      if (!parsed.success)
        throw new Error(
          `MCP error -32602: Input validation error: Invalid arguments for tool ${name}: ${parsed.error.message}`,
        );
      return handler(parsed.data, origin);
    },
  };
}

type ToolName = keyof typeof TOOL_DEFINITIONS;

const TOOLS: Record<ToolName, Tool> = {
  searchHarmonyOSDocumentation: defineTool(
    "searchHarmonyOSDocumentation",
    "Search HarmonyOS Documentation",
    SEARCH_INPUT_SCHEMA,
    async ({ query, language }, origin) =>
      renderSearchMarkdown(await searchHarmonyOSDocs(query, language, origin)),
  ),
  fetchHarmonyOSDocumentation: defineTool(
    "fetchHarmonyOSDocumentation",
    "Fetch HarmonyOS Documentation",
    FETCH_DOC_INPUT_SCHEMA,
    async ({ path, language }, origin) => {
      // A URL or /consumer/{en|cn}/doc/ path names the language; `language` is for
      // a bare <catalog>/<path>.
      const page = parseDocsInput(path);
      const { catalogName, pagePath } = splitDocsPath(page.path);
      const { content } = await fetchAndRenderCatalogPage(
        catalogName,
        pagePath,
        page.language ?? language,
        origin,
      );
      return content;
    },
  ),
  fetchHarmonyOSCatalog: defineTool(
    "fetchHarmonyOSCatalog",
    "Fetch HarmonyOS Catalog",
    FETCH_CATALOG_INPUT_SCHEMA,
    async ({ catalogName, language, depth }, origin) =>
      renderCatalogMarkdown(
        await fetchHarmonyOSCatalog(catalogName, language, origin),
        depth,
      ),
  ),
};

/** The tools/list result, built once: start-up time is not charged to a request. */
export const TOOL_LIST = {
  tools: Object.entries(TOOLS).map(([name, { title, inputSchema }]) => ({
    name,
    title,
    description: TOOL_DEFINITIONS[name as ToolName].description,
    inputSchema: zodToJsonSchema(inputSchema, {
      strictUnions: true,
      pipeStrategy: "input",
    }),
    annotations: readOnlyAnnotations,
  })),
};

interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
}

/** Runs a tool. A failure is a result too, so the model can read what went wrong. */
export async function callTool(
  name: string,
  args: unknown,
  origin: string,
): Promise<ToolResult> {
  try {
    if (!Object.hasOwn(TOOLS, name))
      throw new Error(`MCP error -32602: Tool ${name} not found`);
    const text = await TOOLS[name as ToolName].run(args, origin);
    return {
      content: [
        { type: "text", text: assertRenderedMarkdownWithinLimit(text) },
      ],
    };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text }], isError: true };
  }
}
