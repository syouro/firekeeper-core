// Run twice to see history survive a restart. Pass --interactive or one quoted message per turn.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { createAgent, defineMechanism } from "firekeeper-core";
import { OpenAICompatibleModel } from "firekeeper-core/adapters/openai";
import { SqliteStore } from "firekeeper-core/adapters/sqlite";
import { SystemClock } from "firekeeper-core/clock";

// Customize 1 of 3. Give the agent a job and tell it when to use its tool.
const system = "Convert Celsius temperatures with to_fahrenheit. For 'last', repeat the most recent tool result.";

// Customize 2 of 3. Replace the schema and handler together. Validate arguments before doing any work.
const converter = defineMechanism({
  id: "temperature",
  mount: () => ({
    tools: [{
      name: "to_fahrenheit",
      description: "Convert a temperature from degrees Celsius to Fahrenheit.",
      turnKinds: ["chat"],
      parameters: {
        type: "object", properties: { celsius: { type: "number" } },
        required: ["celsius"], additionalProperties: false,
      },
      async execute(args) {
        const c = args?.celsius;
        if (!Number.isFinite(c) || !Number.isFinite(c * 1.8 + 32)) {
          return { isError: true, content: "Supply a finite Celsius temperature." };
        }
        return { content: `${c}°C = ${Number((c * 1.8 + 32).toFixed(2))}°F` };
      },
    }],
  }),
});

// This deterministic demo model only understands temperatures and "last". No network or API key.
const scripted = {
  async *stream({ system, tools, messages }) {
    const latest = messages.at(-1);
    if (process.argv.includes("--trace")) console.log(JSON.stringify({ system, tools, latest }));
    if (latest.role === "tool") {
      yield { type: "content", delta: latest.content };
    } else if (latest.content.toLowerCase() === "last") {
      const receipt = messages.findLast(message => message.role === "tool");
      yield { type: "content", delta: receipt ? `Previous conversion: ${receipt.content}` : "No conversion yet." };
    } else if (/^[+-]?\d+(\.\d+)?\s*°?c?$/i.test(latest.content)) {
      yield { type: "tool_call", call: {
        id: randomUUID(), name: "to_fahrenheit", args: { celsius: parseFloat(latest.content) },
      } };
    } else {
      yield { type: "content", delta: "Try 20 C, -40, or last." };
    }
  },
};

// Customize 3 of 3. Replace the next line with the commented line to send history to a real model.
const model = scripted;
// const model = new OpenAICompatibleModel({ apiKey: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL, baseURL: process.env.OPENAI_BASE_URL });

const store = new SqliteStore(process.env.FIREKEEPER_DB ?? "./chat-tool.db");
let agent;
try {
  agent = createAgent({ system, mechanisms: [converter], turnKinds: { chat: {} } },
    { store, clock: new SystemClock(), model });
  if (model === scripted) console.log("Scripted demo model (offline).");
  const chat = async text => {
    const turn = agent.dispatch({
      id: randomUUID(), by: "user", source: "cli", conversation: "demo",
      turnKind: "chat", input: { text }, reply: { to: "inline" },
    }, { stream: false });
    const result = await turn.outcome;
    if (result.kind === "failed") throw new Error(result.error);
    console.log("Agent>", result.kind === "spoke" ? result.text : result.kind);
  };

  if (process.argv.includes("--interactive")) {
    console.log("Enter a temperature or last. Type /quit to exit.");
    const lines = createInterface({ input: process.stdin, output: process.stdout, prompt: "You> " });
    try {
      lines.prompt();
      for await (const line of lines) {
        const text = line.trim();
        if (text === "/quit") break;
        if (text) await chat(text);
        lines.prompt();
      }
    } finally { lines.close(); }
  } else {
    const inputs = process.argv.slice(2).filter(arg => arg !== "--trace");
    for (const text of inputs.length ? inputs : ["last", "20 C", "last"]) {
      console.log("You>", text);
      await chat(text);
    }
  }
} finally {
  try { await agent?.close(); } finally { store.close(); }
}
