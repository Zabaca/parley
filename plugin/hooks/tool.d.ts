// The send tool this plugin registers (live.ts). Claude Code types an `mcp__` tool name from the MCP tools that were
// connected when it last wrote the types: any name passes where there were none, and only those where there were some.
// Named here, the tool is typed either way.
export {}
declare module 'claude-code' {
  interface McpToolInputs {
    mcp__parley__send: { channel?: string; text: string }
  }
}
