#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import Docker from "dockerode";
import si from "systeminformation";
import { exec } from "child_process";
import { promisify } from "util";

const execAsync = promisify(exec);

// Zod schemas for tool arguments
const ListContainersSchema = z.object({
  all: z.boolean().optional().default(true),
  limit: z.number().optional().default(10),
});

const CheckPortSchema = z.object({
  port: z.number().min(1).max(65535),
  host: z.string().optional().default("0.0.0.0"),
});

const TailLogsSchema = z.object({
  service: z.string().optional(),
  lines: z.number().min(1).max(1000).optional().default(100),
  follow: z.boolean().optional().default(false),
});

const DiskUsageSchema = z.object({
  path: z.string().optional().default("/"),
});

const MonitorCPURamSchema = z.object({
  interval: z.number().min(100).max(10000).optional().default(1000),
  samples: z.number().min(1).max(100).optional().default(1),
});

// Docker client
let docker: Docker | null = null;

function getDocker(): Docker {
  if (!docker) {
    try {
      docker = new Docker();
    } catch (e) {
      throw new Error("Docker not available. Ensure Docker daemon is running.");
    }
  }
  return docker;
}

// Tool implementations
async function listContainers(args: z.infer<typeof ListContainersSchema>) {
  try {
    const dockerClient = getDocker();
    const containers = await dockerClient.listContainers({
      all: args.all,
      limit: args.limit,
    });

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            containers.map((c) => ({
              id: c.Id.slice(0, 12),
              names: c.Names,
              image: c.Image,
              state: c.State,
              status: c.Status,
              ports: c.Ports,
            })),
            null,
            2
          ),
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error listing containers: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function checkPort(args: z.infer<typeof CheckPortSchema>) {
  try {
    const { port, host } = args;

    // Check if port is in use using netstat or lsof
    let result: string;
    try {
      if (process.platform === "win32") {
        const { stdout } = await execAsync(
          `netstat -ano | findstr ":${port}"`
        );
        result = stdout || `Port ${port} is available on ${host}`;
      } else {
        const { stdout } = await execAsync(
          `lsof -i :${port} -P -n 2>/dev/null || echo "Port ${port} is available"`
        );
        result = stdout.trim();
      }
    } catch {
      result = `Port ${port} is available on ${host}`;
    }

    return {
      content: [
        {
          type: "text" as const,
          text: result,
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error checking port: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function tailLogs(args: z.infer<typeof TailLogsSchema>) {
  try {
    const { service, lines } = args;

    if (service) {
      // Try Docker logs first
      try {
        const dockerClient = getDocker();
        const container = dockerClient.getContainer(service);
        const stream = await container.logs({
          stdout: true,
          stderr: true,
          tail: lines,
          follow: false,
        });

        const chunks: Uint8Array[] = [];
        for await (const chunk of stream) {
          chunks.push(new Uint8Array(chunk));
        }

        // Remove Docker log header bytes (8 bytes per frame)
        const logs = Buffer.concat(chunks.map((c) => Buffer.from(c)))
          .toString("utf8")
          .replace(/.{8}/g, "\n")
          .trim();

        return {
          content: [
            {
              type: "text" as const,
              text: logs || "No logs found",
            },
          ],
        };
      } catch {
        // Fall back to journalctl for systemd services
        const { stdout } = await execAsync(
          `journalctl -u ${service} -n ${lines} --no-pager 2>/dev/null || tail -n ${lines} /var/log/syslog`
        );
        return {
          content: [
            {
              type: "text" as const,
              text: stdout.trim() || "No logs found",
            },
          ],
        };
      }
    } else {
      // System logs
      const { stdout } = await execAsync(
        `tail -n ${lines} /var/log/syslog 2>/dev/null || tail -n ${lines} /var/log/messages 2>/dev/null || dmesg | tail -n ${lines}`
      );
      return {
        content: [
          {
            type: "text" as const,
            text: stdout.trim() || "No system logs available",
          },
        ],
      };
    }
  } catch (error) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error reading logs: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function getDiskUsage(args: z.infer<typeof DiskUsageSchema>) {
  try {
    const { path } = args;

    if (process.platform === "win32") {
      const { stdout } = await execAsync(`wmic logicaldisk get size,freespace,caption`);
      return {
        content: [
          {
            type: "text" as const,
            text: stdout.trim(),
          },
        ],
      };
    }

    // Use systeminformation for cross-platform disk info
    const fsSize = await si.fsSize();
    const filtered = path === "/"
      ? fsSize
      : fsSize.filter((fs) => fs.mount.includes(path));

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            filtered.map((fs) => ({
              filesystem: fs.fs,
              mount: fs.mount,
              size: `${(fs.size / 1024 / 1024 / 1024).toFixed(2)} GB`,
              used: `${(fs.used / 1024 / 1024 / 1024).toFixed(2)} GB`,
              available: `${(fs.available / 1024 / 1024 / 1024).toFixed(2)} GB`,
              use_percent: `${fs.use.toFixed(1)}%`,
            })),
            null,
            2
          ),
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error getting disk usage: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

async function monitorCPURam(args: z.infer<typeof MonitorCPURamSchema>) {
  try {
    const { interval, samples } = args;
    const results = [];

    for (let i = 0; i < samples; i++) {
      const [cpu, mem] = await Promise.all([si.currentLoad(), si.mem()]);

      results.push({
        timestamp: new Date().toISOString(),
        cpu: {
          current_load: cpu.currentLoad.toFixed(2),
          avg_load: cpu.avgLoad.toFixed(2),
          cores: cpu.cpus.map((c, idx) => ({
            core: idx,
            load: c.load.toFixed(2),
          })),
        },
        memory: {
          total: `${(mem.total / 1024 / 1024 / 1024).toFixed(2)} GB`,
          free: `${(mem.free / 1024 / 1024 / 1024).toFixed(2)} GB`,
          used: `${(mem.used / 1024 / 1024 / 1024).toFixed(2)} GB`,
          available: `${(mem.available / 1024 / 1024 / 1024).toFixed(2)} GB`,
          percent_used: ((mem.used / mem.total) * 100).toFixed(2),
        },
      });

      if (i < samples - 1) {
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            samples === 1 ? results[0] : results,
            null,
            2
          ),
        },
      ],
    };
  } catch (error) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error monitoring CPU/RAM: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

// MCP Server setup
const server = new Server(
  {
    name: "mcp-terminal-monitor",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// List tools handler
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "list_docker_containers",
        description:
          "List Docker containers with their status, ports, and health. Read-only operation.",
        inputSchema: {
          type: "object",
          properties: {
            all: {
              type: "boolean",
              description: "Include stopped containers",
              default: true,
            },
            limit: {
              type: "number",
              description: "Maximum number of containers to return",
              default: 10,
            },
          },
        },
      },
      {
        name: "check_port_conflicts",
        description:
          "Check if a specific port is in use on the system. Helps identify port conflicts.",
        inputSchema: {
          type: "object",
          properties: {
            port: {
              type: "number",
              description: "Port number to check (1-65535)",
              minimum: 1,
              maximum: 65535,
            },
            host: {
              type: "string",
              description: "Host address to check",
              default: "0.0.0.0",
            },
          },
          required: ["port"],
        },
      },
      {
        name: "tail_system_logs",
        description:
          "Retrieve recent system or Docker container logs. Supports filtering by service name.",
        inputSchema: {
          type: "object",
          properties: {
            service: {
              type: "string",
              description:
                "Service/container name to filter logs (optional for system logs)",
            },
            lines: {
              type: "number",
              description: "Number of log lines to retrieve",
              minimum: 1,
              maximum: 1000,
              default: 100,
            },
            follow: {
              type: "boolean",
              description: "Follow logs in real-time (not recommended for MCP)",
              default: false,
            },
          },
        },
      },
      {
        name: "get_disk_usage",
        description:
          "Get disk usage statistics for filesystems. Shows size, used, available space.",
        inputSchema: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Mount point or path to check",
              default: "/",
            },
          },
        },
      },
      {
        name: "monitor_cpu_ram",
        description:
          "Monitor CPU and RAM usage with configurable sampling. Returns current load and memory stats.",
        inputSchema: {
          type: "object",
          properties: {
            interval: {
              type: "number",
              description: "Sampling interval in milliseconds",
              minimum: 100,
              maximum: 10000,
              default: 1000,
            },
            samples: {
              type: "number",
              description: "Number of samples to collect",
              minimum: 1,
              maximum: 100,
              default: 1,
            },
          },
        },
      },
    ],
  };
});

// Call tool handler
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case "list_docker_containers": {
        const parsed = ListContainersSchema.parse(args);
        return await listContainers(parsed);
      }
      case "check_port_conflicts": {
        const parsed = CheckPortSchema.parse(args);
        return await checkPort(parsed);
      }
      case "tail_system_logs": {
        const parsed = TailLogsSchema.parse(args);
        return await tailLogs(parsed);
      }
      case "get_disk_usage": {
        const parsed = DiskUsageSchema.parse(args);
        return await getDiskUsage(parsed);
      }
      case "monitor_cpu_ram": {
        const parsed = MonitorCPURamSchema.parse(args);
        return await monitorCPURam(parsed);
      }
      default:
        return {
          content: [
            {
              type: "text" as const,
              text: `Unknown tool: ${name}`,
            },
          ],
          isError: true,
        };
    }
  } catch (error) {
    if (error instanceof z.ZodError) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Invalid arguments: ${error.errors.map((e) => e.message).join(", ")}`,
          },
        ],
        isError: true,
      };
    }
    throw error;
  }
});

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("MCP Terminal Monitor server running on stdio");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
