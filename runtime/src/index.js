// The bot runtime: a headless agent loop that runs inside the bot's sandbox, with the bot's disk at
// /mnt/archil/bot and the user's profile disk at /mnt/archil/user (temp dirs in tests and local runs).
export { runBot, DEFAULT_BUDGET, REPLIES } from './run.js';
export { createScope, ScopeError, BOT_ROOT, USER_ROOT } from './scope.js';
export { TOOL_DEFS, runTool, LIMITS } from './tools.js';
export { buildSystemPrompt, eventMessage, BASE_INSTRUCTIONS } from './prompt.js';
export { createAnthropicProvider } from './providers/anthropic.js';
export { createScriptedProvider } from './providers/scripted.js';
