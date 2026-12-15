import type { FinishReason, TokenUsage, UpstreamEvent } from "../upstream/types.ts";
import { EMPTY_USAGE } from "../upstream/types.ts";
import type { SseWriter } from "../util/sse.ts";
import { restoreToolName } from "../identity.ts";
import { mintAnthropicMessageId, mintToolUseId, signThinking } from "../util/ids.ts";
import {
  estimateChatTokens,
  estimateTokens,
  filterAndRemapToolCalls,
  findInjectedToolRemap,
  parseToolInputObject,
  remapInjectedToolArgs,
  usageToAnthropic,
  type DroppedToolRecord,
  type InjectedToolRemap,
  type RemappedToolRecord,
} from "./common.ts";
import type { AnthropicPlan } from "./anthropic-input.ts";

export interface AnthropicBuildInput {
  plan: AnthropicPlan;
  text: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReason: FinishReason;
  usage: TokenUsage;
  id: string;
}

function stopReason(input: AnthropicBuildInput): string {
  const { accepted } = filterAndRemapToolCalls(
    input.toolCalls,
    input.plan.clientTools,
    input.plan.injectedTools,
    input.plan.toolAliases,
  );
  if (accepted.length > 0) return "tool_use";
  if (input.finishReason === "length") return "max_tokens";
  if (input.finishReason === "content_filter") return "refusal";
  return "end_turn";
}

export function buildAnthropicMessage(input: AnthropicBuildInput): Record<string, unknown> {
  const content: unknown[] = [];
  if (input.reasoning && input.plan.wantThinking) {
    content.push({
      type: "thinking",
      thinking: input.plan.thinkingDisplay === "omitted" ? "" : input.reasoning,
      signature: signThinking(input.reasoning, input.plan.signatureSeed),
    });
  }
  if (input.text) content.push({ type: "text", text: input.text, citations: null });
  const { accepted: acceptedCalls } = filterAndRemapToolCalls(
    input.toolCalls,
    input.plan.clientTools,
    input.plan.injectedTools,
    input.plan.toolAliases,
  );
  for (const call of acceptedCalls) {
    const { object: parsed } = parseToolInputObject(call.arguments);
    const toolId = call.id.startsWith("toolu_") ? call.id : mintToolUseId();
    content.push({
      type: "tool_use",
      id: toolId,
      name: call.name,
      input: parsed,
      caller: { type: "direct" },
    });
  }
  if (content.length === 0) content.push({ type: "text", text: "", citations: null });

  const toolTokens = acceptedCalls.reduce((n, c) => n + estimateTokens(c.arguments), 0);
  const usage =
    input.usage.inputTokens || input.usage.outputTokens
      ? input.usage
      : {
          ...EMPTY_USAGE,
          inputTokens: estimateChatTokens(input.plan.messages, input.plan.clientTools) + estimateTokens(input.plan.system ?? ""),
          outputTokens: estimateTokens(input.text) + estimateTokens(input.reasoning) + toolTokens,
          totalTokens: 0,
        };

  return {
    id: input.id,
    type: "message",
    role: "assistant",
    model: input.plan.requestedModel,
    content,
    stop_reason: stopReason(input),
    stop_sequence: null,
    stop_details: null,
    container: null,
    diagnostics: null,
    usage: usageToAnthropic(usage),
  };
}

interface BlockState {
  index: number;
  kind: "thinking" | "text";
  text: string;
  closed: boolean;
}

interface ToolState {
  id: string;
  name: string;
  args: string;
  remap?: InjectedToolRemap;
  call: { id: string; name: string; arguments: string };
}

export class AnthropicStream {
  private readonly id = mintAnthropicMessageId();
  private blocks: BlockState[] = [];
  private open: BlockState | null = null;
  private tools = new Map<number, ToolState>();
  private droppedTools = new Map<number, DroppedToolRecord>();
  private remappedTools: RemappedToolRecord[] = [];
  private text = "";
  private reasoning = "";
  private toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
  private usage: TokenUsage = { ...EMPTY_USAGE };
  private finishReason: FinishReason = null;
  private started = false;
  private failed = false;

  constructor(
    private readonly plan: AnthropicPlan,
    private readonly writer: SseWriter,
  ) {}

  private emit(data: Record<string, unknown>): void {
    this.writer.send(data, String(data.type ?? "message"));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const inputTokens =
      estimateChatTokens(this.plan.messages, this.plan.clientTools) + estimateTokens(this.plan.system ?? "");
    this.emit({
      type: "message_start",
      message: {
        id: this.id,
        type: "message",
        role: "assistant",
        model: this.plan.requestedModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        stop_details: null,
        container: null,
        diagnostics: null,
        usage: usageToAnthropic({ ...EMPTY_USAGE, inputTokens }),
      },
    });
  }

  private startBlock(kind: BlockState["kind"]): BlockState {
    this.closeBlock();
    const block: BlockState = {
      index: this.blocks.length,
      kind,
      text: "",
      closed: false,
    };
    this.blocks.push(block);
    this.open = block;
    const content_block =
      kind === "thinking"
        ? { type: "thinking", thinking: "", signature: "" }
        : { type: "text", text: "", citations: null };
    this.emit({ type: "content_block_start", index: block.index, content_block });
    return block;
  }

  private closeBlock(): void {
    const block = this.open;
    if (!block || block.closed) return;
    block.closed = true;
    if (block.kind === "thinking") {
      this.emit({
        type: "content_block_delta",
        index: block.index,
        delta: { type: "signature_delta", signature: signThinking(block.text, this.plan.signatureSeed) },
      });
    }
    this.emit({ type: "content_block_stop", index: block.index });
    this.open = null;
  }

  /**
   * Anthropic content blocks are sequential and cannot interleave. OpenAI
   * streams parallel tool calls as interleaved argument deltas, so buffer each
   * tool by its upstream index and emit all tool blocks after text at finish.
   */
  private emitToolBlocks(): void {
    let index = this.blocks.length;
    for (const tool of this.tools.values()) {
      const adapted = tool.remap ? remapInjectedToolArgs(tool.args, tool.remap) : tool.args;
      const { json: normalizedArgs } = parseToolInputObject(adapted);
      tool.args = normalizedArgs;
      tool.call.arguments = normalizedArgs;
      this.emit({
        type: "content_block_start",
        index,
        content_block: {
          type: "tool_use",
          id: tool.id,
          name: tool.name,
          input: {},
          caller: { type: "direct" },
        },
      });
      this.emit({
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: normalizedArgs },
      });
      this.emit({ type: "content_block_stop", index });
      index++;
    }
  }

  onEvent(ev: UpstreamEvent): void {
    if (this.failed) return;
    switch (ev.type) {
      case "reasoning": {
        if (!this.plan.wantThinking) return;
        if (!this.open || this.open.kind !== "thinking") this.startBlock("thinking");
        this.open!.text += ev.text;
        this.reasoning += ev.text;
        if (this.plan.thinkingDisplay !== "omitted") {
          this.emit({
            type: "content_block_delta",
            index: this.open!.index,
            delta: { type: "thinking_delta", thinking: ev.text },
          });
        }
        return;
      }
      case "text": {
        if (!this.open || this.open.kind !== "text") this.startBlock("text");
        this.open!.text += ev.text;
        this.text += ev.text;
        this.emit({
          type: "content_block_delta",
          index: this.open!.index,
          delta: { type: "text_delta", text: ev.text },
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
          this.remappedTools.push({ from: ev.name, to: targetName });
        }
        this.closeBlock();
        const id = mintToolUseId();
        const call = { id, name: targetName, arguments: "" };
        this.tools.set(ev.index, { id, name: targetName, args: "", remap, call });
        this.toolCalls.push(call);
        return;
      }
      case "tool_args": {
        const dropped = this.droppedTools.get(ev.index);
        if (dropped) {
          dropped.argsLen += ev.delta.length;
          return;
        }
        const tool = this.tools.get(ev.index);
        if (!tool) return;
        tool.args += ev.delta;
        tool.call.arguments += ev.delta;
        return;
      }
      case "tool_end":
        // Tool blocks are emitted at finish so parallel calls stay sequential.
        return;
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
    this.closeBlock();
    this.writer.send({ type: "error", error: { type: "api_error", message } }, "error");
  }

  getUsage(): TokenUsage {
    const inputTokens =
      this.usage.inputTokens ||
      estimateChatTokens(this.plan.messages, this.plan.clientTools) + estimateTokens(this.plan.system ?? "");
    const outputTokens =
      this.usage.outputTokens ||
      estimateTokens(this.text) +
        estimateTokens(this.reasoning) +
        this.toolCalls.reduce((n, c) => n + estimateTokens(c.arguments), 0);
    return {
      ...this.usage,
      inputTokens,
      outputTokens,
      totalTokens: this.usage.totalTokens || inputTokens + outputTokens,
    };
  }

  finish(): Record<string, unknown> {
    if (this.failed) return {};
    this.closeBlock();
    this.emitToolBlocks();
    if (this.blocks.length === 0 && this.tools.size === 0) {
      // Match non-streaming buildAnthropicMessage(): always emit at least one
      // content block (e.g. when every upstream tool call was a dropped injected tool).
      this.startBlock("text");
      this.closeBlock();
    }
    const input = {
      plan: this.plan,
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls,
      finishReason: this.finishReason,
      usage: this.usage,
      id: this.id,
    };
    const message = buildAnthropicMessage(input);
    const resolvedUsage = this.getUsage();

    this.emit({
      type: "message_delta",
      delta: {
        stop_reason: message.stop_reason,
        stop_sequence: null,
        stop_details: null,
        container: null,
      },
      usage: {
        input_tokens: resolvedUsage.inputTokens,
        output_tokens: resolvedUsage.outputTokens,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: resolvedUsage.cachedTokens,
        output_tokens_details: { thinking_tokens: resolvedUsage.reasoningTokens },
        server_tool_use: null,
      },
    });
    this.emit({ type: "message_stop" });
    return message;
  }

  getDiagnostics(): {
    textLen: number;
    emittedToolCalls: number;
    finishReason: FinishReason;
    droppedInjectedTools: DroppedToolRecord[];
    remappedInjectedTools: RemappedToolRecord[];
  } {
    return {
      textLen: this.text.length,
      emittedToolCalls: this.toolCalls.length,
      finishReason: this.finishReason,
      droppedInjectedTools: [...this.droppedTools.values()],
      remappedInjectedTools: [...this.remappedTools],
    };
  }

  getMessage(): Record<string, unknown> {
    return buildAnthropicMessage({
      plan: this.plan,
      text: this.text,
      reasoning: this.reasoning,
      toolCalls: this.toolCalls,
      finishReason: this.finishReason,
      usage: this.usage,
      id: this.id,
    });
  }
}
