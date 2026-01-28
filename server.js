import "dotenv/config";
import express from "express";
import { randomUUID } from "crypto";
import { spawn } from "child_process";
import { mkdir, readdir, copyFile, stat, watch } from "fs/promises";
import { watch as fsWatch } from "fs";
import path from "path";

// Store running tasks
const runningTasks = new Map();

// Demo output directory
const DEMOS_DIR = "/Users/ericl/conductor/workspaces/notion-next/guangzhou-v1/.context/feedback-pipeline/demos";

// Playwright screenshots directory (configured in .mcp.json)
const PLAYWRIGHT_SCREENSHOTS_DIR = "/Users/ericl/conductor/workspaces/notion-next/guangzhou-v1/.context/feedback-pipeline/playwright-screenshots";

// Notion API configuration for callbacks
const NOTION_API_TOKEN = process.env.NOTION_API_TOKEN;
const NOTION_API_BASE = "https://api.notion.com/v1";

/**
 * Add a comment to a Notion page using the Comments API.
 * This is used to notify the user when a task completes (since bot-created threads
 * don't trigger notifications, but page comments do).
 */
async function addPageComment(pageId, comment) {
  if (!NOTION_API_TOKEN) {
    console.log("[COMMENT] No NOTION_API_TOKEN set, skipping page comment");
    return null;
  }

  if (!pageId) {
    console.log("[COMMENT] No page_id provided, skipping comment");
    return null;
  }

  console.log(`[COMMENT] Adding comment to page ${pageId}`);

  try {
    const response = await fetch(`${NOTION_API_BASE}/comments`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${NOTION_API_TOKEN}`,
        "Content-Type": "application/json",
        "Notion-Version": "2022-06-28",
      },
      body: JSON.stringify({
        parent: { page_id: pageId },
        rich_text: [{ type: "text", text: { content: comment } }],
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[COMMENT] Failed to add comment: ${response.status} ${errorText}`);
      return null;
    }

    const result = await response.json();
    console.log(`[COMMENT] Successfully added comment to page ${pageId}`);
    return result;
  } catch (error) {
    console.error(`[COMMENT] Error adding comment:`, error);
    return null;
  }
}

/**
 * Format page comment for task completion - includes links to demo and chat thread.
 */
function formatPageComment(taskId, taskInfo, demoUrl, threadId) {
  const status = taskInfo.status === "completed" ? "✅ Task completed" : "❌ Task failed";
  const type = taskInfo.type === "reproduce_bug" ? "Bug reproduction" : "Build fix";

  let comment = `${status}: ${type}\n`;
  comment += `Demo: ${demoUrl}\n`;

  if (threadId) {
    comment += `Continue chat: Open "All chats" in Bug Wizard to find the thread\n`;
  }

  // Add brief summary
  if (taskInfo.output) {
    const lines = taskInfo.output.split('\n').filter(l => l.trim());
    const summary = lines.slice(-3).join('\n').substring(0, 300);
    if (summary) {
      comment += `\nSummary:\n${summary}`;
    }
  }

  return comment;
}

/**
 * Send a message to a Notion agent thread using the Agents SDK API.
 * This is used to notify the custom agent when a task completes.
 */
async function notifyAgent(agentId, threadId, message) {
  if (!NOTION_API_TOKEN) {
    console.log("[CALLBACK] No NOTION_API_TOKEN set, skipping agent notification");
    return null;
  }

  if (!agentId) {
    console.log("[CALLBACK] No agent_id provided, skipping notification");
    return null;
  }

  console.log(`[CALLBACK] Notifying agent ${agentId} on thread ${threadId || "(new thread)"}`);

  try {
    const body = { message };
    if (threadId) {
      body.thread_id = threadId;
    }

    const response = await fetch(`${NOTION_API_BASE}/agents/${agentId}/chat`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${NOTION_API_TOKEN}`,
        "Content-Type": "application/json",
        "Notion-Version": "2022-06-28",
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[CALLBACK] Failed to notify agent: ${response.status} ${errorText}`);
      return null;
    }

    const result = await response.json();
    console.log(`[CALLBACK] Successfully notified agent. Thread: ${result.thread_id}`);
    return result;
  } catch (error) {
    console.error(`[CALLBACK] Error notifying agent:`, error);
    return null;
  }
}

/**
 * Format task results for the callback message to the agent.
 */
function formatTaskResultMessage(taskId, taskInfo, demoUrl) {
  const status = taskInfo.status === "completed" ? "✅ COMPLETED" : "❌ FAILED";
  const type = taskInfo.type === "reproduce_bug" ? "Bug Reproduction" : "Build Fix";

  let message = `**${type} ${status}**\n\n`;
  message += `**Task ID:** ${taskId}\n`;
  message += `**Duration:** ${taskInfo.startTime} → ${taskInfo.endTime}\n`;

  if (taskInfo.exitCode !== 0) {
    message += `**Exit Code:** ${taskInfo.exitCode}\n`;
  }

  message += `\n**Demo URL:** ${demoUrl}\n`;

  // Add summary from output (first 2000 chars)
  if (taskInfo.output) {
    const summary = taskInfo.output.substring(0, 2000);
    message += `\n**Summary:**\n${summary}`;
    if (taskInfo.output.length > 2000) {
      message += "\n... (truncated)";
    }
  }

  if (taskInfo.status === "failed" && taskInfo.errorOutput) {
    message += `\n\n**Errors:**\n${taskInfo.errorOutput.substring(0, 500)}`;
  }

  return message;
}

const app = express();

// Store sessions with their response streams
const sessions = new Map();

// Parse JSON for POST requests
app.use(express.json());

// Serve demo files statically
app.use("/demos", express.static(DEMOS_DIR));

// Log requests
app.use((req, res, next) => {
  console.log(`[${req.method}] ${req.path}${req.url.includes('?') ? '?' + req.url.split('?')[1] : ''}`);
  next();
});

// Ensure directories exist
await mkdir(DEMOS_DIR, { recursive: true });
await mkdir(PLAYWRIGHT_SCREENSHOTS_DIR, { recursive: true });

/**
 * Watch for new screenshots in the Playwright output directory and copy them
 * to the active task's demo directory. Returns a cleanup function to stop watching.
 */
function watchForScreenshots(taskId, demoDir) {
  const copiedFiles = new Set();
  let checkInterval;

  const copyNewScreenshots = async () => {
    try {
      const files = await readdir(PLAYWRIGHT_SCREENSHOTS_DIR);
      const pngFiles = files.filter(f => f.endsWith('.png') || f.endsWith('.jpg') || f.endsWith('.jpeg'));

      for (const file of pngFiles) {
        if (!copiedFiles.has(file)) {
          const srcPath = path.join(PLAYWRIGHT_SCREENSHOTS_DIR, file);
          const destPath = path.join(demoDir, file);
          try {
            const fileStat = await stat(srcPath);
            // Only copy files modified in the last 5 minutes (likely from current task)
            if (Date.now() - fileStat.mtimeMs < 5 * 60 * 1000) {
              await copyFile(srcPath, destPath);
              copiedFiles.add(file);
              console.log(`[SCREENSHOT] Copied ${file} to ${taskId}`);
            }
          } catch (err) {
            // File might be in use, try again later
          }
        }
      }
    } catch (err) {
      // Directory might not exist yet
    }
  };

  // Check for new screenshots every 2 seconds
  checkInterval = setInterval(copyNewScreenshots, 2000);

  // Initial check
  copyNewScreenshots();

  // Return cleanup function
  return () => {
    if (checkInterval) clearInterval(checkInterval);
  };
}

// Handle SSE connection at root (Notion's expected pattern)
app.get("/", (req, res) => {
  if (!req.headers.accept?.includes("text/event-stream")) {
    return res.json({ name: "claude-code-bridge", status: "ok" });
  }

  console.log("[SSE] New connection");

  // Set SSE headers
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.flushHeaders();

  const sessionId = randomUUID();

  // Store session
  sessions.set(sessionId, { res, initialized: false });

  console.log(`[SSE] Session created: ${sessionId}`);

  // Send endpoint URL to client
  res.write(`event: endpoint\ndata: /?sessionId=${sessionId}\n\n`);

  // Handle connection close
  res.on("close", () => {
    console.log(`[SSE] Session closed: ${sessionId}`);
    sessions.delete(sessionId);
  });

  // Keep connection alive
  const keepAlive = setInterval(() => {
    if (sessions.has(sessionId)) {
      res.write(": keepalive\n\n");
    } else {
      clearInterval(keepAlive);
    }
  }, 30000);
});

// Handle MCP messages via POST
app.post("/", async (req, res) => {
  const sessionId = req.query.sessionId;
  const session = sessions.get(sessionId);

  if (!session) {
    console.log(`[POST] No session: ${sessionId}`);
    return res.status(400).json({ error: "Invalid session" });
  }

  const message = req.body;
  console.log(`[POST] Message for ${sessionId}:`, message.method);

  try {
    // Handle MCP JSON-RPC messages
    if (message.method === "initialize") {
      const response = {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          serverInfo: { name: "claude-code-bridge", version: "1.0.0" },
          capabilities: { tools: {} },
        },
      };
      session.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      session.initialized = true;
      res.status(202).json({ status: "accepted" });

    } else if (message.method === "notifications/initialized") {
      res.status(202).json({ status: "accepted" });

    } else if (message.method === "tools/list") {
      const response = {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: [
            {
              name: "ping",
              description: "Test connectivity - returns pong",
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "reproduce_bug",
              description: "Reproduce a bug using Playwright browser automation. This starts the Notion dev server, uses Claude Code with Playwright MCP to reproduce the bug, and captures screenshots of the reproduction. IMPORTANT: Always pass callback_agent_id, callback_thread_id, and callback_page_id so you receive a notification when the task completes.",
              inputSchema: {
                type: "object",
                properties: {
                  bug_description: {
                    type: "string",
                    description: "Detailed description of the bug to reproduce"
                  },
                  reproduction_steps: {
                    type: "string",
                    description: "Step-by-step instructions on how to reproduce the bug (optional - Claude will figure it out if not provided)"
                  },
                  callback_agent_id: {
                    type: "string",
                    description: "REQUIRED: Your agent ID (2f5b4835f58b8068ba3500927783d4bc) - results will be sent back to you when complete"
                  },
                  callback_thread_id: {
                    type: "string",
                    description: "REQUIRED: The current thread ID you are chatting in - results will be posted to this thread so the user gets notified"
                  },
                  callback_page_id: {
                    type: "string",
                    description: "REQUIRED: The page ID of the task/feedback item in Notion - a comment will be added with results and demo link"
                  },
                },
                required: ["bug_description", "callback_agent_id", "callback_thread_id", "callback_page_id"],
              },
            },
            {
              name: "build_fix",
              description: "Build a fix or feature using Claude Code. Creates a branch, implements the changes, runs tests, and optionally verifies with Playwright. IMPORTANT: Always pass callback_agent_id, callback_thread_id, and callback_page_id so you receive a notification when the task completes.",
              inputSchema: {
                type: "object",
                properties: {
                  description: {
                    type: "string",
                    description: "What to build or fix - be specific about the desired outcome"
                  },
                  plan: {
                    type: "string",
                    description: "The implementation plan (optional - Claude will create one if not provided)"
                  },
                  verify_with_playwright: {
                    type: "boolean",
                    description: "Whether to verify the fix works using Playwright browser automation (default: true)"
                  },
                  callback_agent_id: {
                    type: "string",
                    description: "REQUIRED: Your agent ID (2f5b4835f58b8068ba3500927783d4bc) - results will be sent back to you when complete"
                  },
                  callback_thread_id: {
                    type: "string",
                    description: "REQUIRED: The current thread ID you are chatting in - results will be posted to this thread so the user gets notified"
                  },
                  callback_page_id: {
                    type: "string",
                    description: "REQUIRED: The page ID of the task/feedback item in Notion - a comment will be added with results and demo link"
                  },
                },
                required: ["description", "callback_agent_id", "callback_thread_id", "callback_page_id"],
              },
            },
            {
              name: "get_task_status",
              description: "Check the status and output of a running or completed task",
              inputSchema: {
                type: "object",
                properties: {
                  task_id: { type: "string", description: "The task ID returned by reproduce_bug or build_fix" },
                },
                required: ["task_id"],
              },
            },
          ],
        },
      };
      session.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      res.status(202).json({ status: "accepted" });

    } else if (message.method === "tools/call") {
      const toolName = message.params?.name;
      const toolArgs = message.params?.arguments || {};

      console.log(`[TOOL] Calling ${toolName} with:`, toolArgs);

      let result;
      if (toolName === "ping") {
        result = { content: [{ type: "text", text: "pong - connection successful!" }] };

      } else if (toolName === "reproduce_bug") {
        const taskId = randomUUID();
        const videoDir = path.join(DEMOS_DIR, taskId);
        await mkdir(videoDir, { recursive: true });

        // Accept either bug_description or description for flexibility
        const bugDescription = toolArgs.bug_description || toolArgs.description;
        const reproSteps = toolArgs.reproduction_steps || toolArgs.steps || "";

        // Callback info for notifying the agent when complete
        const callbackAgentId = toolArgs.callback_agent_id;
        const callbackThreadId = toolArgs.callback_thread_id;
        const callbackPageId = toolArgs.callback_page_id;

        const prompt = `You are reproducing a bug in the Notion app.

BUG DESCRIPTION:
${bugDescription}

${reproSteps ? `REPRODUCTION STEPS:\n${reproSteps}\n` : ""}

YOUR TASK:
1. First, check if the dev server is running on port 3030 with: notion ai check-server-ready --port 3030
   - If not running, start it on port 3030: notion ai start-server --port 3030
   - Wait for it to be ready before proceeding
2. Use Playwright MCP to reproduce this bug:
   - Navigate to localhost:3030
   - Follow the local-debugging-playwright skill for login (email: test@gmail.com, code: test)
   - Reproduce the bug step by step
   - Take screenshots at key moments using browser_take_screenshot
3. When done, summarize:
   - Whether the bug was successfully reproduced
   - What you observed
   - The screenshots you captured

IMPORTANT: Use the Playwright MCP tools (browser_navigate, browser_click, browser_type, browser_snapshot, browser_take_screenshot).
For screenshots, use descriptive filenames like "step-1-login.png", "step-2-bug-visible.png", etc. Screenshots will be automatically collected.`;

        console.log(`[TASK] Starting reproduce_bug ${taskId}`);

        const claudeProcess = spawn("claude", ["--dangerously-skip-permissions", "-p", prompt], {
          cwd: "/Users/ericl/conductor/workspaces/notion-next/guangzhou-v1",
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });

        let output = "";
        let errorOutput = "";

        const demoUrl = `http://localhost:3333/demos/${taskId}/`;

        // Start watching for screenshots from Playwright
        const stopWatching = watchForScreenshots(taskId, videoDir);

        // Store task info BEFORE setting up handlers so we can update it incrementally
        const taskInfoObj = {
          type: "reproduce_bug",
          status: "running",
          bugDescription,
          videoDir,
          startTime: new Date().toISOString(),
          output: "",
          errorOutput: "",
          process: claudeProcess,
          callbackAgentId,
          callbackThreadId,
          callbackPageId,
          demoUrl,
          stopWatching,
        };
        runningTasks.set(taskId, taskInfoObj);

        claudeProcess.stdout.on("data", (data) => {
          output += data.toString();
          taskInfoObj.output = output; // Update live for streaming
          console.log(`[TASK ${taskId}] stdout:`, data.toString().substring(0, 200));
        });

        claudeProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
          taskInfoObj.errorOutput = errorOutput; // Update live for streaming
          console.log(`[TASK ${taskId}] stderr:`, data.toString().substring(0, 200));
        });

        claudeProcess.on("close", async (code) => {
          const taskInfo = runningTasks.get(taskId);
          if (taskInfo) {
            taskInfo.status = code === 0 ? "completed" : "failed";
            taskInfo.exitCode = code;
            taskInfo.output = output;
            taskInfo.errorOutput = errorOutput;
            taskInfo.endTime = new Date().toISOString();
            console.log(`[TASK ${taskId}] Completed with code ${code}`);

            // Stop watching for screenshots after a brief delay to catch any final ones
            setTimeout(() => {
              if (taskInfo.stopWatching) taskInfo.stopWatching();
            }, 5000);

            // Notify the agent if callback info was provided
            let notifyResult = null;
            if (taskInfo.callbackAgentId) {
              const callbackMessage = formatTaskResultMessage(taskId, taskInfo, taskInfo.demoUrl);
              notifyResult = await notifyAgent(taskInfo.callbackAgentId, taskInfo.callbackThreadId, callbackMessage);
            }

            // Add a comment to the page with demo link and thread reference
            if (taskInfo.callbackPageId) {
              const threadId = notifyResult?.thread_id || taskInfo.callbackThreadId;
              const pageComment = formatPageComment(taskId, taskInfo, taskInfo.demoUrl, threadId);
              await addPageComment(taskInfo.callbackPageId, pageComment);
            }
          }
        });

        result = {
          content: [{
            type: "text",
            text: JSON.stringify({
              task_id: taskId,
              type: "reproduce_bug",
              status: "started",
              message: callbackAgentId
                ? "Bug reproduction started. You will be notified when complete with screenshots and results."
                : "Bug reproduction started. Use get_task_status to check progress. Screenshots will be saved and a demo URL provided when complete.",
              demo_url: demoUrl,
              will_callback: !!callbackAgentId,
              will_comment: !!callbackPageId,
            }),
          }],
        };

      } else if (toolName === "build_fix") {
        const taskId = randomUUID();
        const videoDir = path.join(DEMOS_DIR, taskId);
        await mkdir(videoDir, { recursive: true });

        const description = toolArgs.description;
        const plan = toolArgs.plan || "";
        const verifyWithPlaywright = toolArgs.verify_with_playwright !== false;

        // Callback info for notifying the agent when complete
        const callbackAgentId = toolArgs.callback_agent_id;
        const callbackThreadId = toolArgs.callback_thread_id;
        const callbackPageId = toolArgs.callback_page_id;

        const prompt = `You are building a fix/feature for the Notion app.

DESCRIPTION:
${description}

${plan ? `IMPLEMENTATION PLAN:\n${plan}\n` : ""}

YOUR TASK:
1. Create a new git branch for this work: git checkout -b fix/${taskId.substring(0, 8)}
2. Implement the fix/feature:
   - Search the codebase to understand the relevant code
   - Make the necessary changes
   - Follow existing code patterns and style
3. Run relevant tests: notion test <relevant-test-files>
4. Run typecheck: notion typecheck --go (if you made TypeScript changes)
${verifyWithPlaywright ? `5. Verify the fix works using Playwright:
   - Check dev server on port 3030: notion ai check-server-ready --port 3030
   - If not running, start it: notion ai start-server --port 3030
   - Navigate to localhost:3030 and use Playwright MCP to verify the fix
   - Take screenshots showing it works using browser_take_screenshot
   - Use descriptive filenames like "verification-1.png", "verification-2.png", etc.` : ""}
6. When done, provide a summary:
   - Branch name
   - Files changed
   - What was fixed/built
   - Test results
   - ${verifyWithPlaywright ? "Screenshots captured showing the fix works" : ""}

IMPORTANT:
- Make minimal, focused changes
- Don't over-engineer
- Follow the existing codebase patterns`;

        console.log(`[TASK] Starting build_fix ${taskId}`);

        const claudeProcess = spawn("claude", ["--dangerously-skip-permissions", "-p", prompt], {
          cwd: "/Users/ericl/conductor/workspaces/notion-next/guangzhou-v1",
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });

        let output = "";
        let errorOutput = "";

        const demoUrl = verifyWithPlaywright ? `http://localhost:3333/demos/${taskId}/` : null;
        const branchName = `fix/${taskId.substring(0, 8)}`;

        // Start watching for screenshots from Playwright (if verifying)
        const stopWatching = verifyWithPlaywright ? watchForScreenshots(taskId, videoDir) : null;

        // Store task info BEFORE setting up handlers so we can update it incrementally
        const taskInfoObj = {
          type: "build_fix",
          status: "running",
          description,
          videoDir,
          branchName,
          startTime: new Date().toISOString(),
          output: "",
          errorOutput: "",
          process: claudeProcess,
          callbackAgentId,
          callbackThreadId,
          callbackPageId,
          demoUrl,
          stopWatching,
        };
        runningTasks.set(taskId, taskInfoObj);

        claudeProcess.stdout.on("data", (data) => {
          output += data.toString();
          taskInfoObj.output = output; // Update live for streaming
          console.log(`[TASK ${taskId}] stdout:`, data.toString().substring(0, 200));
        });

        claudeProcess.stderr.on("data", (data) => {
          errorOutput += data.toString();
          taskInfoObj.errorOutput = errorOutput; // Update live for streaming
          console.log(`[TASK ${taskId}] stderr:`, data.toString().substring(0, 200));
        });

        claudeProcess.on("close", async (code) => {
          const taskInfo = runningTasks.get(taskId);
          if (taskInfo) {
            taskInfo.status = code === 0 ? "completed" : "failed";
            taskInfo.exitCode = code;
            taskInfo.output = output;
            taskInfo.errorOutput = errorOutput;
            taskInfo.endTime = new Date().toISOString();
            console.log(`[TASK ${taskId}] Completed with code ${code}`);

            // Stop watching for screenshots after a brief delay to catch any final ones
            setTimeout(() => {
              if (taskInfo.stopWatching) taskInfo.stopWatching();
            }, 5000);

            // Notify the agent if callback info was provided
            let notifyResult = null;
            if (taskInfo.callbackAgentId) {
              const callbackMessage = formatTaskResultMessage(taskId, taskInfo, taskInfo.demoUrl || "N/A");
              notifyResult = await notifyAgent(taskInfo.callbackAgentId, taskInfo.callbackThreadId, callbackMessage);
            }

            // Add a comment to the page with demo link and thread reference
            if (taskInfo.callbackPageId) {
              const threadId = notifyResult?.thread_id || taskInfo.callbackThreadId;
              const pageComment = formatPageComment(taskId, taskInfo, taskInfo.demoUrl || "N/A", threadId);
              await addPageComment(taskInfo.callbackPageId, pageComment);
            }
          }
        });

        result = {
          content: [{
            type: "text",
            text: JSON.stringify({
              task_id: taskId,
              type: "build_fix",
              status: "started",
              branch: branchName,
              message: callbackAgentId
                ? "Build started. You will be notified when complete with results and any verification screenshots."
                : "Build started. Use get_task_status to check progress.",
              demo_url: demoUrl,
              will_callback: !!callbackAgentId,
              will_comment: !!callbackPageId,
            }),
          }],
        };

      } else if (toolName === "get_task_status") {
        const taskId = toolArgs.task_id;
        const taskInfo = runningTasks.get(taskId);

        if (!taskInfo) {
          result = {
            content: [{
              type: "text",
              text: JSON.stringify({ error: "Task not found", task_id: taskId }),
            }],
            isError: true,
          };
        } else {
          result = {
            content: [{
              type: "text",
              text: JSON.stringify({
                task_id: taskId,
                type: taskInfo.type,
                status: taskInfo.status,
                startTime: taskInfo.startTime,
                endTime: taskInfo.endTime,
                exitCode: taskInfo.exitCode,
                output: taskInfo.output?.substring(0, 10000) || "",
                errorOutput: taskInfo.errorOutput?.substring(0, 2000) || "",
                demo_url: taskInfo.videoDir ? `http://localhost:3333/demos/${taskId}/` : null,
              }),
            }],
          };
        }

      } else {
        result = { content: [{ type: "text", text: `Unknown tool: ${toolName}` }], isError: true };
      }

      const response = { jsonrpc: "2.0", id: message.id, result };
      session.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      res.status(202).json({ status: "accepted" });

    } else if (message.method === "resources/list") {
      const response = {
        jsonrpc: "2.0",
        id: message.id,
        result: { resources: [] },
      };
      session.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      res.status(202).json({ status: "accepted" });

    } else if (message.method === "prompts/list") {
      const response = {
        jsonrpc: "2.0",
        id: message.id,
        result: { prompts: [] },
      };
      session.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      res.status(202).json({ status: "accepted" });

    } else {
      console.log(`[POST] Unknown method: ${message.method}`);
      const response = {
        jsonrpc: "2.0",
        id: message.id,
        result: {},
      };
      session.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      res.status(202).json({ status: "accepted" });
    }
  } catch (error) {
    console.error(`[POST] Error:`, error);
    res.status(500).json({ error: error.message });
  }
});

// Health check
app.get("/health", (req, res) => {
  res.json({ status: "ok", sessions: sessions.size, tasks: runningTasks.size });
});

// List all tasks with their status
app.get("/tasks", (req, res) => {
  const tasks = [];
  for (const [taskId, info] of runningTasks) {
    tasks.push({
      task_id: taskId,
      type: info.type,
      status: info.status,
      startTime: info.startTime,
      endTime: info.endTime,
      exitCode: info.exitCode,
      description: info.bugDescription || info.description,
      output_preview: info.output?.substring(0, 500) || "",
      demo_url: `http://localhost:3333/demos/${taskId}/`,
    });
  }
  res.json({ tasks });
});

// Get single task details
app.get("/tasks/:taskId", (req, res) => {
  const info = runningTasks.get(req.params.taskId);
  if (!info) {
    return res.status(404).json({ error: "Task not found" });
  }
  res.json({
    task_id: req.params.taskId,
    type: info.type,
    status: info.status,
    startTime: info.startTime,
    endTime: info.endTime,
    exitCode: info.exitCode,
    description: info.bugDescription || info.description,
    output: info.output || "",
    errorOutput: info.errorOutput || "",
    demo_url: `http://localhost:3333/demos/${req.params.taskId}/`,
  });
});

// List demos as HTML
app.get("/demos", async (req, res) => {
  try {
    const demos = await readdir(DEMOS_DIR);
    const html = `<!DOCTYPE html>
<html><head><title>Demos</title></head>
<body>
<h1>Demo Recordings</h1>
<ul>
${demos.map(d => `<li><a href="/demos/${d}/">${d}</a></li>`).join('\n')}
</ul>
</body></html>`;
    res.send(html);
  } catch {
    res.send("<h1>No demos yet</h1>");
  }
});

// Live progress page with SSE streaming
app.get("/demos/:taskId/", async (req, res) => {
  const taskId = req.params.taskId;
  const taskInfo = runningTasks.get(taskId);

  // Serve the live progress HTML page
  const html = `<!DOCTYPE html>
<html>
<head>
  <title>Task Progress - ${taskId.substring(0, 8)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      max-width: 1200px;
      margin: 0 auto;
      padding: 20px;
      background: #1a1a2e;
      color: #eee;
    }
    h1 { color: #fff; margin-bottom: 5px; }
    .status {
      display: inline-block;
      padding: 4px 12px;
      border-radius: 20px;
      font-weight: bold;
      margin-bottom: 20px;
    }
    .status.running { background: #f39c12; color: #000; }
    .status.completed { background: #27ae60; color: #fff; }
    .status.failed { background: #e74c3c; color: #fff; }
    .meta { color: #888; margin-bottom: 20px; }
    .section { margin: 20px 0; }
    .section h2 {
      color: #fff;
      font-size: 16px;
      margin-bottom: 10px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .section h2 .dot {
      width: 8px;
      height: 8px;
      background: #27ae60;
      border-radius: 50%;
      animation: pulse 1s infinite;
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.3; }
    }
    .log-container {
      background: #0d0d1a;
      border: 1px solid #333;
      border-radius: 8px;
      padding: 15px;
      max-height: 400px;
      overflow-y: auto;
      font-family: 'Monaco', 'Menlo', monospace;
      font-size: 13px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .screenshots {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
      gap: 20px;
    }
    .screenshot {
      background: #0d0d1a;
      border: 1px solid #333;
      border-radius: 8px;
      overflow: hidden;
    }
    .screenshot img {
      width: 100%;
      display: block;
    }
    .screenshot .label {
      padding: 10px;
      font-size: 12px;
      color: #888;
    }
    .empty { color: #666; font-style: italic; }
    .spinner {
      display: inline-block;
      width: 16px;
      height: 16px;
      border: 2px solid #333;
      border-top-color: #f39c12;
      border-radius: 50%;
      animation: spin 1s linear infinite;
      margin-right: 8px;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <h1>🔍 Task Progress</h1>
  <div class="meta">Task ID: ${taskId}</div>
  <div id="status" class="status running"><span class="spinner"></span>Starting...</div>

  <div class="section">
    <h2><span class="dot" id="live-dot"></span> Live Output</h2>
    <div id="logs" class="log-container">Waiting for output...</div>
  </div>

  <div class="section">
    <h2>📸 Screenshots</h2>
    <div id="screenshots" class="screenshots">
      <div class="empty">Screenshots will appear here as they're captured...</div>
    </div>
  </div>

  <script>
    const taskId = "${taskId}";
    const logsEl = document.getElementById('logs');
    const statusEl = document.getElementById('status');
    const screenshotsEl = document.getElementById('screenshots');
    const liveDot = document.getElementById('live-dot');
    let lastOutput = '';
    let seenScreenshots = new Set();

    // Connect to SSE stream for live updates
    const eventSource = new EventSource('/progress/' + taskId + '/stream');

    eventSource.onmessage = (event) => {
      const data = JSON.parse(event.data);

      // Update status
      statusEl.className = 'status ' + data.status;
      if (data.status === 'running') {
        statusEl.innerHTML = '<span class="spinner"></span>' + (data.description || 'Running...');
      } else if (data.status === 'completed') {
        statusEl.textContent = '✅ Completed';
        liveDot.style.display = 'none';
        eventSource.close();
      } else if (data.status === 'failed') {
        statusEl.textContent = '❌ Failed (exit code: ' + data.exitCode + ')';
        liveDot.style.display = 'none';
        eventSource.close();
      }

      // Update logs (only append new content)
      if (data.output && data.output !== lastOutput) {
        logsEl.textContent = data.output || 'No output yet...';
        logsEl.scrollTop = logsEl.scrollHeight;
        lastOutput = data.output;
      }

      // Update screenshots
      if (data.screenshots && data.screenshots.length > 0) {
        const newScreenshots = data.screenshots.filter(s => !seenScreenshots.has(s));
        if (newScreenshots.length > 0 || seenScreenshots.size === 0) {
          screenshotsEl.innerHTML = data.screenshots.map(s => {
            seenScreenshots.add(s);
            return '<div class="screenshot"><img src="' + s + '?t=' + Date.now() + '" /><div class="label">' + s + '</div></div>';
          }).join('');
        }
      }
    };

    eventSource.onerror = () => {
      // Connection closed, task probably done
      liveDot.style.display = 'none';
    };
  </script>
</body>
</html>`;
  res.send(html);
});

// SSE endpoint for streaming task progress
app.get("/progress/:taskId/stream", async (req, res) => {
  const taskId = req.params.taskId;
  const taskInfo = runningTasks.get(taskId);

  // Set SSE headers
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.flushHeaders();

  // Send initial state
  const sendUpdate = async () => {
    const info = runningTasks.get(taskId);
    if (!info) {
      res.write('data: {"status": "not_found"}\n\n');
      res.end();
      return false;
    }

    // Get current screenshots
    let screenshots = [];
    try {
      const files = await readdir(info.videoDir);
      screenshots = files
        .filter(f => f.endsWith('.png') || f.endsWith('.jpg'))
        .sort();
    } catch {}

    const update = {
      status: info.status,
      description: info.bugDescription || info.description,
      output: info.output || "",
      errorOutput: info.errorOutput || "",
      exitCode: info.exitCode,
      startTime: info.startTime,
      endTime: info.endTime,
      screenshots,
    };

    res.write(`data: ${JSON.stringify(update)}\n\n`);
    return info.status === "running";
  };

  // Send updates every second while running
  const interval = setInterval(async () => {
    const stillRunning = await sendUpdate();
    if (!stillRunning) {
      clearInterval(interval);
      res.end();
    }
  }, 1000);

  // Send initial update immediately
  await sendUpdate();

  // Clean up on client disconnect
  res.on("close", () => {
    clearInterval(interval);
  });
});

// Simple test endpoint
app.get("/test/simple", async (req, res) => {
  const taskId = randomUUID();
  console.log(`[SIMPLE TEST] Starting ${taskId}`);

  const claudeProcess = spawn("claude", ["--dangerously-skip-permissions", "-p", "Say hello and exit"], {
    cwd: "/Users/ericl/conductor/workspaces/notion-next/guangzhou-v1",
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  let errorOutput = "";

  claudeProcess.stdout.on("data", (data) => {
    const text = data.toString();
    output += text;
    console.log(`[SIMPLE ${taskId}] STDOUT:`, text.substring(0, 200));
  });

  claudeProcess.stderr.on("data", (data) => {
    const text = data.toString();
    errorOutput += text;
    console.log(`[SIMPLE ${taskId}] STDERR:`, text.substring(0, 200));
  });

  claudeProcess.on("error", (err) => {
    console.log(`[SIMPLE ${taskId}] ERROR:`, err);
  });

  claudeProcess.on("close", (code, signal) => {
    console.log(`[SIMPLE ${taskId}] CLOSED: code=${code}, signal=${signal}`);
    console.log(`[SIMPLE ${taskId}] OUTPUT:`, output.substring(0, 500));
  });

  res.json({ task_id: taskId, message: "Check server logs" });
});

// TEST ENDPOINTS - bypass MCP for direct testing
app.post("/test/reproduce_bug", async (req, res) => {
  const { description, steps, callback_agent_id, callback_thread_id } = req.body;
  const taskId = randomUUID();
  const videoDir = path.join(DEMOS_DIR, taskId);
  await mkdir(videoDir, { recursive: true });
  const demoUrl = `http://localhost:3333/demos/${taskId}/`;

  const prompt = `You are reproducing a bug in the Notion app.

BUG DESCRIPTION:
${description}

${steps ? `REPRODUCTION STEPS:\n${steps}\n` : ""}

YOUR TASK:
1. First, check if the dev server is running on port 3030 with: notion ai check-server-ready --port 3030
   - If not running, start it on port 3030: notion ai start-server --port 3030
   - Wait for it to be ready before proceeding
2. Use Playwright MCP to reproduce this bug:
   - Navigate to localhost:3030
   - Follow the local-debugging-playwright skill for login (email: test@gmail.com, code: test)
   - Reproduce the bug step by step
   - Take screenshots at key moments using browser_take_screenshot
3. When done, summarize:
   - Whether the bug was successfully reproduced
   - What you observed
   - The screenshots you captured

IMPORTANT: Use the Playwright MCP tools (browser_navigate, browser_click, browser_type, browser_snapshot, browser_take_screenshot).
For screenshots, use descriptive filenames like "step-1-login.png", "step-2-bug-visible.png", etc. Screenshots will be automatically collected.`;

  console.log(`[TEST] Starting reproduce_bug ${taskId}`);
  console.log(`[TEST] Description: ${description}`);

  const claudeProcess = spawn("claude", ["--dangerously-skip-permissions", "-p", prompt], {
    cwd: "/Users/ericl/conductor/workspaces/notion-next/guangzhou-v1",
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  let errorOutput = "";

  // Start watching for screenshots from Playwright
  const stopWatching = watchForScreenshots(taskId, videoDir);

  // Store task info BEFORE setting up handlers so we can update it incrementally
  const taskInfoObj = {
    type: "reproduce_bug",
    status: "running",
    bugDescription: description,
    videoDir,
    startTime: new Date().toISOString(),
    output: "",
    errorOutput: "",
    process: claudeProcess,
    callbackAgentId: callback_agent_id,
    callbackThreadId: callback_thread_id,
    demoUrl,
    stopWatching,
  };
  runningTasks.set(taskId, taskInfoObj);

  claudeProcess.stdout.on("data", (data) => {
    const text = data.toString();
    output += text;
    taskInfoObj.output = output; // Update live for streaming
    console.log(`[TASK ${taskId}]`, text);
  });

  claudeProcess.stderr.on("data", (data) => {
    const text = data.toString();
    errorOutput += text;
    taskInfoObj.errorOutput = errorOutput; // Update live for streaming
    console.error(`[TASK ${taskId} ERR]`, text);
  });

  claudeProcess.on("close", async (code) => {
    const taskInfo = runningTasks.get(taskId);
    if (taskInfo) {
      taskInfo.status = code === 0 ? "completed" : "failed";
      taskInfo.exitCode = code;
      taskInfo.output = output;
      taskInfo.errorOutput = errorOutput;
      taskInfo.endTime = new Date().toISOString();
      console.log(`[TASK ${taskId}] Completed with code ${code}`);

      // Stop watching for screenshots after a brief delay to catch any final ones
      setTimeout(() => {
        if (taskInfo.stopWatching) taskInfo.stopWatching();
      }, 5000);

      // Notify the agent if callback info was provided
      if (taskInfo.callbackAgentId) {
        const callbackMessage = formatTaskResultMessage(taskId, taskInfo, taskInfo.demoUrl);
        await notifyAgent(taskInfo.callbackAgentId, taskInfo.callbackThreadId, callbackMessage);
      }
    }
  });

  res.json({
    task_id: taskId,
    status: "started",
    demo_url: `http://localhost:3333/demos/${taskId}/`,
    monitor_url: `http://localhost:3333/tasks/${taskId}`,
    logs: "tail -f /tmp/mcp-server.log",
  });
});

// CORS
app.options("*", (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.sendStatus(204);
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`
========================================
Claude Code Bridge MCP Server
========================================
http://localhost:${PORT}

Tools:
  - ping: Test connectivity
  - reproduce_bug: Reproduce a bug with Playwright, capture screenshots
  - build_fix: Build a fix/feature, optionally verify with Playwright
  - get_task_status: Check task progress/output

Callbacks:
  - NOTION_API_TOKEN: ${NOTION_API_TOKEN ? "✓ configured" : "✗ not set (callbacks disabled)"}

Demos served at: http://localhost:${PORT}/demos/
========================================
`);
});
