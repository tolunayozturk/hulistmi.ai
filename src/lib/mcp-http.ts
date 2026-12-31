import { MAX_MCP_REQUEST_BYTES } from "./fetch";
import { callTool, MCP_SERVER_INFO, TOOL_LIST } from "./mcp";

// The MCP Streamable HTTP transport for a server that keeps no session: each POST
// carries one JSON-RPC message and gets its whole answer back. Written out here, not
// built with the MCP SDK, because the SDK needs a new server for each request, which
// cost more CPU than most of the requests themselves.

const PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
];

const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  ServerError: -32000,
} as const;

type JsonObject = Record<string, unknown>;

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function handleMcpRequest(
  request: Request,
  origin: string,
): Promise<Response> {
  // No stream to open with GET and no session to end with DELETE. The transport spec
  // says a server without them answers 405.
  if (request.method !== "POST")
    return refuse(405, ErrorCode.ServerError, "Method not allowed", {
      Allow: "POST",
    });

  const declared = Number(request.headers.get("Content-Length") ?? "NaN");
  if (!Number.isFinite(declared) || declared > MAX_MCP_REQUEST_BYTES)
    return bodyTooLarge();
  const accept = request.headers.get("Accept") ?? "";
  if (
    !accept.includes("application/json") ||
    !accept.includes("text/event-stream")
  )
    return refuse(
      406,
      ErrorCode.ServerError,
      "Not Acceptable: Client must accept both application/json and text/event-stream",
    );
  if (!request.headers.get("Content-Type")?.includes("application/json"))
    return refuse(
      415,
      ErrorCode.ServerError,
      "Unsupported Media Type: Content-Type must be application/json",
    );

  const text = await request.text();
  if (text.length > MAX_MCP_REQUEST_BYTES) return bodyTooLarge();
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return refuse(400, ErrorCode.ParseError, "Parse error");
  }
  // The rate limit counts requests, so a request carries one message. MCP 2025-06-18
  // removed batching.
  if (Array.isArray(message))
    return refuse(
      400,
      ErrorCode.InvalidRequest,
      "JSON-RPC batches are not supported",
    );
  if (!isObject(message) || message.jsonrpc !== "2.0")
    return refuse(400, ErrorCode.InvalidRequest, "Invalid Request");

  const { id, method, params } = message;
  // A notification, or a response to a request this server never sends.
  if (typeof method === "string" ? id === undefined : isResponse(message))
    return new Response(null, { status: 202 });
  if (
    typeof method !== "string" ||
    (typeof id !== "string" && !Number.isSafeInteger(id)) ||
    (params !== undefined && !isObject(params))
  )
    return refuse(400, ErrorCode.InvalidRequest, "Invalid Request");

  try {
    const result = await dispatch(method, params ?? {}, origin);
    return answer({ result, jsonrpc: "2.0", id });
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    const { code, message } = error;
    return answer({ jsonrpc: "2.0", id, error: { code, message } });
  }
}

function isResponse(message: JsonObject): boolean {
  return (
    message.id !== undefined &&
    (message.result !== undefined || message.error !== undefined)
  );
}

function dispatch(
  method: string,
  params: JsonObject,
  origin: string,
): unknown | Promise<unknown> {
  switch (method) {
    case "initialize":
      return initialize(params.protocolVersion);
    case "ping":
      return {};
    case "tools/list":
      return TOOL_LIST;
    case "tools/call":
      if (typeof params.name !== "string")
        throw new RpcError(
          ErrorCode.InvalidParams,
          "Invalid params: name must be a string",
        );
      return callTool(params.name, params.arguments, origin);
    default:
      throw new RpcError(ErrorCode.MethodNotFound, "Method not found");
  }
}

function initialize(requested: unknown) {
  if (typeof requested !== "string")
    throw new RpcError(
      ErrorCode.InvalidParams,
      "Invalid params: protocolVersion must be a string",
    );
  return {
    protocolVersion: PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : PROTOCOL_VERSIONS[0],
    capabilities: { tools: { listChanged: true } },
    serverInfo: MCP_SERVER_INFO,
  };
}

function answer(message: JsonObject): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    },
  });
}

function refuse(
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status, headers: { "Cache-Control": "no-store", ...headers } },
  );
}

function bodyTooLarge(): Response {
  return Response.json(
    { error: "Request body too large" },
    { status: 413, headers: { "Cache-Control": "no-store" } },
  );
}
