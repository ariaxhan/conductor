#!/usr/bin/env node
/**
 * Conductor: Bridge between Claude Desktop and Claude Code
 *
 * This MCP server allows Claude Desktop to communicate with Claude Code
 * via the Agent SDK. Vision documents and prompts sent from Desktop are
 * executed by Code, with results streamed back.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

// State
let currentProject: string | null = null;
let lastSessionId: string | null = null;

// Create MCP server
const server = new McpServer({
  name: "conductor",
  version: "1.0.0",
});

/**
 * Format SDK messages for readable output
 */
function formatMessage(msg: SDKMessage): string | null {
  if (msg.type === "assistant" && msg.message.content) {
    const parts: string[] = [];
    for (const block of msg.message.content) {
      if (block.type === "text") {
        parts.push(block.text);
      } else if (block.type === "tool_use") {
        parts.push(`[Tool: ${block.name}]`);
      }
    }
    return parts.join("\n");
  }

  if (msg.type === "result") {
    if (msg.subtype === "success") {
      return `\n--- Result ---\n${msg.result}`;
    } else {
      return `\n--- Error (${msg.subtype}) ---\n${msg.errors?.join("\n") ?? "Unknown error"}`;
    }
  }

  if (msg.type === "system" && msg.subtype === "init") {
    lastSessionId = msg.session_id;
    return `[Session initialized: ${msg.session_id}]`;
  }

  return null;
}

// Tool: Set the project directory
server.tool(
  "set_project",
  "Set the working directory for Claude Code execution",
  {
    path: z.string().describe("Absolute path to the project directory"),
  },
  async ({ path }) => {
    currentProject = path;
    return {
      content: [
        {
          type: "text" as const,
          text: `Project set to: ${path}`,
        },
      ],
    };
  }
);

// Tool: Execute a prompt via Claude Code
server.tool(
  "execute",
  "Execute a prompt using Claude Code's capabilities (read files, run commands, edit code)",
  {
    prompt: z.string().describe("The prompt or vision document to execute"),
    project: z
      .string()
      .optional()
      .describe("Project directory (uses current if not specified)"),
    allowedTools: z
      .array(z.string())
      .optional()
      .describe(
        "Tools to allow (e.g., ['Read', 'Edit', 'Bash']). Defaults to all."
      ),
  },
  async ({ prompt, project, allowedTools }) => {
    const workDir = project ?? currentProject ?? process.cwd();
    const output: string[] = [];

    try {
      for await (const msg of query({
        prompt,
        options: {
          cwd: workDir,
          allowedTools: allowedTools,
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          systemPrompt: { type: "preset", preset: "claude_code" },
          tools: { type: "preset", preset: "claude_code" },
          settingSources: ["project"],
        },
      })) {
        const formatted = formatMessage(msg);
        if (formatted) {
          output.push(formatted);
        }

        // Capture session ID for potential resume
        if (msg.type === "system" && msg.subtype === "init") {
          lastSessionId = msg.session_id;
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: output.join("\n\n") || "Execution completed with no output.",
          },
        ],
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        content: [
          {
            type: "text" as const,
            text: `Error during execution: ${errorMessage}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// Tool: Continue a previous session
server.tool(
  "continue_session",
  "Continue a previous Claude Code session with a follow-up prompt",
  {
    prompt: z.string().describe("Follow-up prompt or instructions"),
    sessionId: z
      .string()
      .optional()
      .describe("Session ID to resume (uses last session if not specified)"),
  },
  async ({ prompt, sessionId }) => {
    const resumeId = sessionId ?? lastSessionId;

    if (!resumeId) {
      return {
        content: [
          {
            type: "text" as const,
            text: "No session to continue. Run 'execute' first.",
          },
        ],
        isError: true,
      };
    }

    const output: string[] = [];

    try {
      for await (const msg of query({
        prompt,
        options: {
          resume: resumeId,
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          systemPrompt: { type: "preset", preset: "claude_code" },
          settingSources: ["project"],
        },
      })) {
        const formatted = formatMessage(msg);
        if (formatted) {
          output.push(formatted);
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: output.join("\n\n") || "Continued session with no output.",
          },
        ],
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        content: [
          {
            type: "text" as const,
            text: `Error continuing session: ${errorMessage}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// Tool: Get current status
server.tool(
  "get_status",
  "Get the current Conductor status (project, session info)",
  {},
  async () => {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              currentProject: currentProject ?? "(not set)",
              lastSessionId: lastSessionId ?? "(none)",
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

// Tool: Execute vision handoff
server.tool(
  "execute_vision",
  "Execute a vision/planning document using Claude Code. Designed for handoffs from planning sessions.",
  {
    vision: z
      .string()
      .describe("The vision document content (markdown, requirements, specs)"),
    flowcharts: z
      .string()
      .optional()
      .describe("Optional flowchart/diagram content"),
    project: z.string().describe("Absolute path to the project directory"),
    instruction: z
      .string()
      .optional()
      .describe(
        "Optional specific instruction (e.g., 'start with tests', 'focus on auth module')"
      ),
  },
  async ({ vision, flowcharts, project, instruction }) => {
    const output: string[] = [];

    // Build the full prompt
    let fullPrompt = `# Vision Document\n\n${vision}`;

    if (flowcharts) {
      fullPrompt += `\n\n# Flowcharts & Diagrams\n\n${flowcharts}`;
    }

    if (instruction) {
      fullPrompt += `\n\n# Specific Instructions\n\n${instruction}`;
    }

    fullPrompt += `\n\n---\n\nExecute this vision document. Read and understand the requirements, then implement them step by step.`;

    try {
      for await (const msg of query({
        prompt: fullPrompt,
        options: {
          cwd: project,
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          systemPrompt: { type: "preset", preset: "claude_code" },
          tools: { type: "preset", preset: "claude_code" },
          settingSources: ["project"],
        },
      })) {
        const formatted = formatMessage(msg);
        if (formatted) {
          output.push(formatted);
        }

        if (msg.type === "system" && msg.subtype === "init") {
          lastSessionId = msg.session_id;
          currentProject = project;
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text:
              output.join("\n\n") ||
              "Vision execution completed with no output.",
          },
        ],
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        content: [
          {
            type: "text" as const,
            text: `Error executing vision: ${errorMessage}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Conductor MCP server running on stdio");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
