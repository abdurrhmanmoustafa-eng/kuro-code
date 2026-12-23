'use strict';
// Kuro Code SDK: run the Kuro Code agent from your own Node.js code.
//
//   const { query, run } = require('k3-labs/sdk');
//   for await (const event of query({ prompt: 'Fix the failing test', options: { cwd, permissionMode: 'acceptEdits' } })) {
//     if (event.type === 'result') console.log(event.result);
//   }
//
// It is the same engine as the app and the `k3` command (settings, extensions, MCP servers, hooks,
// permission rules), without a window. Steps that need approval are refused unless allowed by
// options.allowedTools, a permissionMode, or your options.canUseTool callback.
module.exports = require('../electron/headless');
