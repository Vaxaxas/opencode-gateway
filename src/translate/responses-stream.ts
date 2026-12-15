import type { FinishReason, TokenUsage, UpstreamEvent } from "../upstream/types.ts";
import { EMPTY_USAGE } from "../upstream/types.ts";
import { restoreToolName } from "../identity.ts";
import { mintReasoningItemId, mintResponseItemId } from "../util/ids.ts";
import {
  ensureJsonArguments,
  estimateChatTokens,
  estimateTokens,
  filterAndRemapToolCalls,
  findInjectedToolRemap,
  remapInjectedToolArgs,
  usageToOpenAI,
  type DroppedToolRecord,
  type InjectedToolRemap,
  type RemappedToolRecord,
} from "./common.ts";
import type { SseWriter } from "../util/sse.ts";
import type { ResponsesPlan } from "./responses-input.ts";

function baseResponse(plan: ResponsesPlan, id: string, createdAt: number, status: string): Record<string, unknown> {
  return {
    id,
    object: "response",
    created_at: createdAt,
    status,
    background: plan.background,
    error: null,
    incomplete_details: null,
    instructions: plan.instructions,
    max_output_tokens: plan.maxTokens,
    max_tool_calls: plan.maxToolCalls,
    model: plan.requestedModel,
    output: [],
    output_text: "",
    parallel_tool_calls: plan.parallelToolCalls,
    previous_response_id: plan.previousResponseId,
    prompt_cache_key: plan.raw.prompt_cache_key ?? null,
    prompt_cache_retention: null,
    reasoning: plan.raw.reasoning ?? null,
    safety_identifier: plan.raw.safety_identifier ?? null,
    service_tier: "default",
    store: plan.store,
    temperature: plan.temperature,
    text: plan.text,
    tool_choice: plan.toolChoice ?? "auto",
    tools: plan.originalTools,
    top_p: plan.topP,
    truncation: plan.truncation,
    usage: null,
    user: plan.raw.user ?? null,
    metadata: plan.metadata,
    conversation: plan.conversationId ? { id: plan.conversationId } : null,
    access_programs: null,
    completed_at: null,
    input_transformations: [],
    moderation: null,
    prompt_cache_diagnostics: null,
    tool_usage: null,
  };
}

export function createResponseEnvelope(
  plan: ResponsesPlan,
  id: string,
  status: "queued" | "in_progress" | "completed" | "cancelled" | "failed" | "incomplete",
  createdAt = Math.floor(Date.now() / 1000),
): Record<string, unknown> {
  return baseResponse(plan, id, createdAt, status);
}

export interface ResponseBuildInput {
  plan: ResponsesPlan;
  id: string;
  createdAt: number;
  text: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason: FinishReason;
  usage: TokenUsage;
  /** Streaming builds its output from the items it already emitted. */
  output?: unknown[];
}

function customToolInput(argumentsText: string): string {
  try {
    const parsed = JSON.parse(argumentsText);
    if (parsed && typeof parsed.input === "string") return parsed.input;
  } catch {
    // The model did not produce valid JSON; pass the raw input through.
  }
  return argumentsText;
}

export function buildOutputItems(input: ResponseBuildInput): unknown[] {
  const output: unknown[] = [];
  if (input.reasoning && input.plan.wantReasoning) {
    output.push({
      id: mintReasoningItemId(),
      type: "reasoning",
      summary: [{ type: "summary_text", text: input.reasoning }],
      status: "completed",
    });
  }
  if (input.text) {
    output.push({
      id: mintResponseItemId("msg"),
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: input.text, annotations: [] }],
      status: "completed",
    });
  }
  const { accepted: acceptedCalls } = filterAndRemapToolCalls(
    input.toolCalls,
    input.plan.clientTools,
    input.plan.injectedTools,
    input.plan.toolAliases,
  );
  for (const call of acceptedCalls.slice(0, input.plan.maxToolCalls ?? undefined)) {
    const custom = input.plan.customTools.has(call.name);
    if (custom) {
      output.push({
        id: mintResponseItemId("ctc"),
        type: "custom_tool_call",
        call_id: call.id,
        name: call.name,
        input: customToolInput(call.arguments),
        status: "completed",
      });
    } else {
      output.push({
        id: mintResponseItemId("fc"),
        type: "function_call",
        call_id: call.id,
        name: call.name,
        arguments: call.arguments.trim() || "{}",
        status: "completed",
      });
    }
  }
  return output;
}

export function buildResponse(input: ResponseBuildInput): Record<string, unknown> {
  const incomplete = input.finishReason === "length" || input.finishReason === "content_filter";
  const status = incomplete ? "incomplete" : "completed";
  const output = input.output ?? buildOutputItems(input);
  const outputText = output
    .filter((item: any) => item.type === "message")
    .flatMap((item: any) => item.content.map((c: any) => c.text))
    .join("");
  const acceptedCalls = filterAndRemapToolCalls(
    input.toolCalls,
    input.plan.clientTools,
    input.plan.injectedTools,
    input.plan.toolAliases,
  ).accepted.slice(0, input.plan.maxToolCalls ?? undefined);
  const toolTokens = acceptedCalls.reduce((n, c) => n + estimateTokens(c.arguments), 0);
  const estInput = estimateChatTokens(input.plan.messages, input.plan.clientTools);
  const estOutput = estimateTokens(input.text) + estimateTokens(input.reasoning) + toolTokens;
  const usage =
    input.usage.inputTokens || input.usage.outputTokens
      ? input.usage
      : {
          ...EMPTY_USAGE,
          inputTokens: estInput,
          outputTokens: estOutput,
          totalTokens: estInput + estOutput,
        };

  const response = baseResponse(input.plan, input.id, input.createdAt, status);
  response.output = output;
  response.output_text = outputText;
  response.usage = usageToOpenAI(usage);
  response.completed_at = status === "completed" ? Math.floor(Date.now() / 1000) : null;
  if (status === "incomplete") {
    response.incomplete_details = {
      reason: input.finishReason === "content_filter" ? "content_filter" : "max_output_tokens",
    };
  }
  return response;
}

interface ItemState {
  kind: "reasoning" | "message" | "function" | "custom";
  id: string;
  index: number;
  text: string;
  itemId: string;
  callId?: string;
  name?: string;
  remap?: InjectedToolRemap;
  call?: { id: string; name: string; arguments: string };
  status: "in_progress" | "completed" | "incomplete";
  closed: boolean;
}

export class ResponsesStream {
  private seq = 0;
  private readonly items: ItemState[] = [];
  private text = "";
  private reasoning = "";
  private toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  private usage: TokenUsage = { ...EMPTY_USAGE };
  private finishReason: FinishReason = null;
  private openMessage: ItemState | null = null;
  private openReasoning: ItemState | null = null;
  private openTools = new Map<number, ItemState>();
  private droppedTools = new Map<number, DroppedToolRecord>();
  private remappedTools: RemappedToolRecord[] = [];
  private started = false;
  private failed = false;
  private errorMessage: string | null = null;

  constructor(
    private readonly plan: ResponsesPlan,
    private readonly id: string,
    private readonly writer: SseWriter,
    private readonly createdAt = Math.floor(Date.now() / 1000),
  ) {}

  private emit(type: string, fields: Record<string, unknown>): void {
    this.writer.send({ type, sequence_number: this.seq++, ...fields }, type);
  }

  private snapshot(status: string, output: unknown[] = []): Record<string, unknown> {
    const snap = baseResponse(this.plan, this.id, this.createdAt, status);
    snap.output = output;
    snap.output_text = output
      .filter((i: any) => i.type === "message")
      .flatMap((i: any) => i.content.map((c: any) => c.text))
      .join("");
    return snap;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const snap = this.snapshot("in_progress");
    this.emit("response.created", { response: snap });
    this.emit("response.in_progress", { response: snap });
  }

  private closeMessage(status: "completed" | "incomplete" = "completed"): void {
    const item = this.openMessage;
    if (!item) return;
    item.closed = true;
    item.status = status;
    this.emit("response.output_text.done", {
      item_id: item.itemId,
      output_index: item.index,
      content_index: 0,
      text: item.text,
      logprobs: [],
    });
    this.emit("response.content_part.done", {
      item_id: item.itemId,
      output_index: item.index,
      content_index: 0,
      part: { type: "output_text", text: item.text, annotations: [] },
    });
    this.emit("response.output_item.done", {
      output_index: item.index,
      item: {
        id: item.itemId,
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: item.text, annotations: [] }],
        status,
      },
    });
    this.openMessage = null;
  }

  private closeReasoning(status: "completed" | "incomplete" = "completed"): void {
    const item = this.openReasoning;
    if (!item) return;
    item.closed = true;
    item.status = status;
    this.emit("response.reasoning_summary_text.done", {
      item_id: item.itemId,
      output_index: item.index,
      summary_index: 0,
      text: item.text,
    });
    this.emit("response.reasoning_summary_part.done", {
      item_id: item.itemId,
      output_index: item.index,
      summary_index: 0,
      part: { type: "summary_text", text: item.text },
    });
    this.emit("response.output_item.done", {
      output_index: item.index,
      item: {
        id: item.itemId,
        type: "reasoning",
        summary: [{ type: "summary_text", text: item.text }],
        status,
      },
    });
    this.openReasoning = null;
  }

  private closeTool(index: number, status: "completed" | "incomplete" = "completed"): void {
    const item = this.openTools.get(index);
    if (!item || item.closed) return;
    item.closed = true;
    item.status = status;
    if (item.kind === "function") {
      const displayArgs = item.remap
        ? remapInjectedToolArgs(item.text, item.remap)
        : (item.text.trim() || "{}");
      const storedArgs = item.remap ? displayArgs : ensureJsonArguments(item.text);
      if (item.remap) {
        item.text = displayArgs;
        this.emit("response.function_call_arguments.delta", {
          item_id: item.itemId,
          output_index: item.index,
          delta: displayArgs,
        });
      }
      if (item.call) item.call.arguments = storedArgs;
      this.emit("response.function_call_arguments.done", {
        item_id: item.itemId,
        output_index: item.index,
        arguments: displayArgs,
      });
      this.emit("response.output_item.done", {
        output_index: item.index,
        item: {
          id: item.itemId,
          type: "function_call",
          call_id: item.callId,
          name: item.name,
          arguments: displayArgs,
          status,
        },
      });
    } else {
      const input = customToolInput(item.text);
      if (input) {
        // Custom tool input is buffered because the upstream represents it as
        // JSON ({"input":"..."}); emitting the raw JSON deltas would make the
        // concatenated deltas disagree with the final `input`.
        this.emit("response.custom_tool_call_input.delta", {
          item_id: item.itemId,
          output_index: item.index,
          delta: input,
        });
      }
      this.emit("response.custom_tool_call_input.done", {
        item_id: item.itemId,
        output_index: item.index,
        input,
      });
      this.emit("response.output_item.done", {
        output_index: item.index,
        item: {
          id: item.itemId,
          type: "custom_tool_call",
          call_id: item.callId,
          name: item.name,
          input,
          status,
        },
      });
    }
    this.openTools.delete(index);
  }

  onEvent(ev: UpstreamEvent): void {
    if (this.failed) return;
    switch (ev.type) {
      case "reasoning": {
        if (!this.plan.wantReasoning) return;
        if (!this.openReasoning || this.openReasoning.closed) {
          this.closeMessage();
          const index = this.items.length;
          const item: ItemState = {
            kind: "reasoning",
            id: `reasoning-${index}`,
            index,
            text: "",
            itemId: mintReasoningItemId(),
            status: "in_progress",
            closed: false,
          };
          this.items.push(item);
          this.openReasoning = item;
          this.emit("response.output_item.added", {
            output_index: index,
            item: { id: item.itemId, type: "reasoning", summary: [], status: "in_progress" },
          });
          this.emit("response.reasoning_summary_part.added", {
            item_id: item.itemId,
            output_index: index,
            summary_index: 0,
            part: { type: "summary_text", text: "" },
          });
        }
        this.openReasoning.text += ev.text;
        this.reasoning += ev.text;
        this.emit("response.reasoning_summary_text.delta", {
          item_id: this.openReasoning.itemId,
          output_index: this.openReasoning.index,
          summary_index: 0,
          delta: ev.text,
        });
        return;
      }
      case "text": {
        this.closeReasoning();
        if (!this.openMessage || this.openMessage.closed) {
          const index = this.items.length;
          const item: ItemState = {
            kind: "message",
            id: `message-${index}`,
            index,
            text: "",
            itemId: mintResponseItemId("msg"),
            status: "in_progress",
            closed: false,
          };
          this.items.push(item);
          this.openMessage = item;
          this.emit("response.output_item.added", {
            output_index: index,
            item: { id: item.itemId, type: "message", role: "assistant", content: [], status: "in_progress" },
          });
          this.emit("response.content_part.added", {
            item_id: item.itemId,
            output_index: index,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          });
        }
        this.openMessage.text += ev.text;
        this.text += ev.text;
        this.emit("response.output_text.delta", {
          item_id: this.openMessage.itemId,
          output_index: this.openMessage.index,
          content_index: 0,
          delta: ev.text,
          logprobs: [],
        });
        return;
      }
      case "tool_start": {
        let targetName = restoreToolName(ev.name, this.plan.toolAliases);
        let remap: InjectedToolRemap | undefined;
        if (this.plan.injectedTools.has(targetName)) {
          const found = findInjectedToolRemap(targetName, this.plan.clientTools);
          if (!found) {
            this.droppedTools.set(ev.index, { name: targetName, argsLen: 0 });
            return;
          }
          remap = found;
          targetName = found.targetName;
        }
        if ((this.plan.maxToolCalls ?? Infinity) <= this.toolCalls.length) return;
        if (remap) this.remappedTools.push({ from: ev.name, to: targetName });
        this.closeReasoning();
        this.closeMessage();
        const custom = this.plan.customTools.has(targetName);
        const index = this.items.length;
        const call = { id: ev.id, name: targetName, arguments: "" };
        const item: ItemState = {
          kind: custom ? "custom" : "function",
          id: `tool-${index}`,
          index,
          text: "",
          itemId: mintResponseItemId(custom ? "ctc" : "fc"),
          callId: ev.id,
          name: targetName,
          remap,
          call,
          status: "in_progress",
          closed: false,
        };
        this.items.push(item);
        this.openTools.set(ev.index, item);
        this.toolCalls.push(call);
        this.emit("response.output_item.added", {
          output_index: index,
          item: custom
            ? { id: item.itemId, type: "custom_tool_call", call_id: ev.id, name: targetName, input: "", status: "in_progress" }
            : {
                id: item.itemId,
                type: "function_call",
                call_id: ev.id,
                name: targetName,
                arguments: "",
                status: "in_progress",
              },
        });
        return;
      }
      case "tool_args": {
        const dropped = this.droppedTools.get(ev.index);
        if (dropped) {
          dropped.argsLen += ev.delta.length;
          return;
        }
        const item = this.openTools.get(ev.index);
        if (!item) return;
        item.text += ev.delta;
        if (item.call) item.call.arguments += ev.delta;
        if (item.kind !== "custom" && !item.remap) {
          this.emit("response.function_call_arguments.delta", {
            item_id: item.itemId,
            output_index: item.index,
            delta: ev.delta,
          });
        }
        return;
      }
      case "usage":
        this.usage = ev.usage;
        return;
      case "finish":
        this.finishReason = ev.reason;
        return;
      case "error":
        this.fail(ev.message);
        return;
      default:
        return;
    }
  }

  fail(message: string): void {
    if (this.failed) return;
    this.failed = true;
    this.errorMessage = message;
    this.closeReasoning("incomplete");
    this.closeMessage("incomplete");
    for (const index of [...this.openTools.keys()]) this.closeTool(index, "incomplete");
    const response = this.snapshot("failed");
    response.error = { code: "upstream_error", message };
    this.emit("response.failed", { response });
  }

  finish(): Record<string, unknown> {
    if (this.failed) {
      return {
        ...this.snapshot("failed"),
        error: this.errorMessage ? { code: "upstream_error", message: this.errorMessage } : null,
      };
    }
    this.closeReasoning();
    this.closeMessage();
    for (const index of [...this.openTools.keys()]) this.closeTool(index);

    const input = {
      plan: this.plan,
      id: this.id,
      createdAt: this.createdAt,
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls,
      finishReason: this.finishReason,
      usage: this.usage,
      output: this.buildOutput(),
    };
    const response = buildResponse(input);
    const status = String(response.status);
    if (status === "incomplete") {
      this.emit("response.incomplete", { response });
    } else {
      this.emit("response.completed", { response });
    }
    return response;
  }

  getResponse(): Record<string, unknown> {
    return buildResponse({
      plan: this.plan,
      id: this.id,
      createdAt: this.createdAt,
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls,
      finishReason: this.finishReason,
      usage: this.usage,
      output: this.buildOutput(),
    });
  }

  /**
   * The final response is built from the items that were actually streamed.
   * Re-deriving the output from text/tool buffers loses ordering when text
   * appears after a tool call, and can leave `output_item.done` ids that are
   * absent from the completed response.
   */
  private buildOutput(): unknown[] {
    const output: unknown[] = [];
    for (const item of this.items) {
      const status = item.status === "incomplete" ? "incomplete" : "completed";
      if (item.kind === "reasoning") {
        output.push({
          id: item.itemId,
          type: "reasoning",
          summary: [{ type: "summary_text", text: item.text }],
          status,
        });
      } else if (item.kind === "message") {
        output.push({
          id: item.itemId,
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: item.text, annotations: [] }],
          status,
        });
      } else if (item.kind === "function") {
        output.push({
          id: item.itemId,
          type: "function_call",
          call_id: item.callId,
          name: item.name,
          arguments: item.text.trim() || "{}",
          status,
        });
      } else {
        output.push({
          id: item.itemId,
          type: "custom_tool_call",
          call_id: item.callId,
          name: item.name,
          input: customToolInput(item.text),
          status,
        });
      }
    }
    return output;
  }

  getResult(): {
    text: string;
    reasoning: string;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
    usage: TokenUsage;
    finishReason: FinishReason;
    droppedInjectedTools: DroppedToolRecord[];
    remappedInjectedTools: RemappedToolRecord[];
  } {
    return {
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls,
      usage: this.usage,
      finishReason: this.finishReason,
      droppedInjectedTools: [...this.droppedTools.values()],
      remappedInjectedTools: [...this.remappedTools],
    };
  }
}
