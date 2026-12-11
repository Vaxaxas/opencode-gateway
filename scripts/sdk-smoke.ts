import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";

const base = process.env.GATEWAY_URL ?? "http://127.0.0.1:8787";
const apiKey = process.env.GATEWAY_API_KEY ?? "test";
const openai = new OpenAI({ baseURL: `${base}/v1`, apiKey });
const anthropic = new Anthropic({ baseURL: base, apiKey });

const model = process.env.SMOKE_MODEL ?? "deepseek-v4.1-flash-free";
const claudeModel = process.env.SMOKE_CLAUDE_MODEL ?? "claude-sonnet-4-5";

const response = await openai.responses.create({
  model,
  input: "Reply with exactly: pong",
  max_output_tokens: 64,
});
console.log("responses:", JSON.stringify({ id: response.id, status: response.status, text: response.output_text }));

const message = await anthropic.messages.create({
  model: claudeModel,
  max_tokens: 64,
  messages: [{ role: "user", content: "Reply with exactly: pong" }],
});
console.log("messages:", JSON.stringify({ id: message.id, stop: message.stop_reason, content: message.content }));

const stream = await openai.responses.create({
  model,
  input: "Count from 1 to 3",
  max_output_tokens: 64,
  stream: true,
});
let streamed = "";
for await (const event of stream) {
  if (event.type === "response.output_text.delta") streamed += event.delta;
}
console.log("responses stream:", JSON.stringify({ text: streamed }));

const antStream = anthropic.messages.stream({
  model: claudeModel,
  max_tokens: 64,
  messages: [{ role: "user", content: "Count from 1 to 3" }],
});
let antText = "";
antStream.on("text", (delta) => {
  antText += delta;
});
await antStream.done();
console.log("messages stream:", JSON.stringify({ text: antText }));

