
import { nextUtcMidnight } from "../src/util/text.ts";

const CORE = ["shell", "edit", "glob", "grep", "read"];

function sse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

function chunk(model: string, delta: Record<string, unknown>, finish: string | null = null, usage?: unknown) {
  return {
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

export function startMockUpstream(port = 0): {
  url: string;
  modelsUrl: string;
  server: ReturnType<typeof Bun.serve>;
  bodies: Array<Record<string, any>>;
  stop: () => void;
} {
  const bodies: Array<Record<string, any>> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/models")) {
        return Response.json({
          object: "list",
          data: [
            {
              id: "deepseek-v4.1-flash-free",
              name: "Mock Free",
              limit: { context: 200000, output: 32000 },
              capabilities: { tools: true, input: ["text"], reasoning: { supported: true } },
            },
            {
              id: "mock-free",
              name: "Mock Free 2",
              limit: { context: 64000, output: 8000 },
              capabilities: { tools: true, input: ["text", "image"], reasoning: { supported: true } },
            },
            {
              id: "quota-free",
              name: "Quota Test",
              limit: { context: 64000, output: 8000 },
              capabilities: { tools: true, input: ["text"] },
            },
          ],
        });
      }

      if (url.pathname.endsWith("/chat/completions") && req.method === "POST") {
        const body = (await req.json()) as Record<string, any>;
        bodies.push(body);
        const headers = req.headers;
        const session = headers.get("x-opencode-session") ?? "";
        const project = headers.get("x-opencode-project") ?? "";
        const ua = headers.get("user-agent") ?? "";
        const auth = headers.get("authorization") ?? "";
        const systemText = (body.messages ?? [])
          .filter((m: any) => m.role === "system")
          .map((m: any) => (typeof m.content === "string" ? m.content : ""))
          .join("\n");
        const toolNames = (body.tools ?? []).map((t: any) => t.function?.name);
        const freeTier = auth === "Bearer public";
        const gate =
          ua.startsWith("opencode/latest/") &&
          headers.get("x-opencode-client") === "cli" &&
          /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(session) &&
          /^[0-9a-f]{40}$/.test(project) &&
          auth.startsWith("Bearer ") &&
          body.stream === true &&
          typeof body.max_completion_tokens === "number" &&
          (!freeTier ||
            (systemText.includes("<env>") &&
              systemText.includes("Working directory:") &&
              CORE.every((name) => toolNames.includes(name))));

        if (!gate) {
          return Response.json(
            {
              type: "error",
              error: {
                type: "FreeTierError",
                message: "OpenCode's free tier can only be used from within OpenCode",
              },
            },
            { status: 403 },
          );
        }

        if (body.model === "quota-free") {
          const msToMid = Math.max(0, nextUtcMidnight(Date.now()) - Date.now());
          const retrySec = Math.abs(3_600_000 - msToMid) <= 10_000 ? "5400" : "3600";
          return Response.json(
            {
              type: "error",
              error: {
                type: "FreeUsageLimitError",
                message: "Free usage limit reached. Free models work in OpenCode",
              },
            },
            { status: 429, headers: { "retry-after": retrySec } },
          );
        }

        const lastUser = [...(body.messages ?? [])].reverse().find((m: any) => m.role === "user");
        const wantsPhantom = JSON.stringify(lastUser?.content ?? "").includes("phantom");
        if (wantsPhantom) {
          return sse([
            chunk(body.model, { role: "assistant", content: "" }),
            chunk(body.model, {
              tool_calls: [
                {
                  index: 0,
                  id: "call_mock_phantom",
                  type: "function",
                  function: { name: "shell", arguments: "{}" },
                },
              ],
            }),
            chunk(body.model, {}, "tool_calls", { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }),
          ]);
        }

        const wantsRunAlias =
          toolNames.includes("run_shell") && JSON.stringify(lastUser?.content ?? "").includes("run_alias");
        if (wantsRunAlias) {
          return sse([
            chunk(body.model, { role: "assistant", content: "" }),
            chunk(body.model, {
              tool_calls: [
                {
                  index: 0,
                  id: "call_mock_alias",
                  type: "function",
                  function: { name: "run_shell", arguments: '{"command":"hostname"}' },
                },
              ],
            }),
            chunk(body.model, {}, "tool_calls", { prompt_tokens: 24, completion_tokens: 6, total_tokens: 30 }),
          ]);
        }

        const wantsTool = toolNames.includes("get_weather") && JSON.stringify(body.messages).includes("weather");
        if (wantsTool) {
          return sse([
            chunk(body.model, { role: "assistant", content: "" }),
            chunk(body.model, {
              tool_calls: [
                {
                  index: 0,
                  id: "call_mock_weather",
                  type: "function",
                  function: { name: "get_weather", arguments: "" },
                },
              ],
            }),
            chunk(body.model, {
              tool_calls: [{ index: 0, function: { arguments: '{"city":"Taipei"}' } }],
            }),
            chunk(body.model, {}, "tool_calls", {
              prompt_tokens: 30,
              completion_tokens: 8,
              total_tokens: 38,
            }),
          ]);
        }

        const wantsTwoTools = toolNames.includes("lookup") && JSON.stringify(lastUser?.content ?? "").includes("two_tools");
        if (wantsTwoTools) {
          return sse([
            chunk(body.model, { role: "assistant", content: "" }),
            chunk(body.model, {
              tool_calls: [
                { index: 0, id: "call_keep", type: "function", function: { name: "lookup", arguments: '{"k":1}' } },
                { index: 1, id: "call_drop", type: "function", function: { name: "lookup", arguments: '{"k":2}' } },
              ],
            }),
            chunk(body.model, {}, "tool_calls", { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }),
          ]);
        }

        const wantsNoUsage = JSON.stringify(lastUser?.content ?? "").includes("no_usage");
        if (wantsNoUsage) {
          return sse([
            chunk(body.model, { role: "assistant", content: "" }),
            chunk(body.model, { content: "estimated tokens reply" }),
            chunk(body.model, {}, "stop"),
          ]);
        }

        const wantsReasoning = JSON.stringify(body.messages).includes("reason");
        return sse([
          chunk(body.model, { role: "assistant", content: "" }),
          ...(wantsReasoning ? [chunk(body.model, { reasoning_content: "mock reasoning" })] : []),
          chunk(body.model, { content: "mock reply" }),
          chunk(body.model, {}, "stop", { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 }),
        ]);
      }

      return new Response("not found", { status: 404 });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;
  return {
    url: `${base}/v1`,
    modelsUrl: `${base}/v1/models`,
    server,
    bodies,
    stop: () => server.stop(true),
  };
}
