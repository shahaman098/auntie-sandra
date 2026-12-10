// Connected apps for Dude's agent.
//
// Online services are remote MCP servers that sign in with OAuth (`opencode mcp auth`
// opens the browser; opencode keeps the tokens in its own data folder). Mac apps need
// no sign-in: the agent drives them with AppleScript.
//
// The agent runs from a workspace folder outside the repo, so which services the user
// connected never lands in git:
//   ~/Library/Application Support/Clicky/agent/opencode.jsonc   (written here)
// built from the agent definition in the repo (local-proxy/agent/opencode.jsonc) plus
// the connected services listed in ~/.config/clicky/connectors.json.
//
// Two agents are written. "clicky-operator" cannot call a connected service's tools
// unless they are read-only: every connected service is denied, then only the known
// readers are allowed back. "clicky-operator-confirmed" has no connected-service deny
// rules. The agent runner is meant to use it only after a single-use approval record
// matches the exact tool and arguments (createConnectedServiceToolApproval and
// consumeConnectedServiceToolApproval below). That makes "ask before sending" a hard
// rule for connected services, not just an instruction in the prompt.
//
// The old implementation denied tool names by loose fragments such as `*send*`. That
// missed writes called `create_*`, `update_*`, `upload_*`, `submit_*`, `move_*` and
// `notion_API-post-page`, while over-blocking readers such as `notion_API-post-search`
// and `list_comments`. This module classifies each tool name by its operation verb and
// generates exact rules when the real tool names are known. Unknown names fail closed.

import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const repositoryAgentConfigPath = path.join(path.dirname(new URL(import.meta.url).pathname), "agent", "opencode.jsonc");
export const agentWorkspaceDirectory = path.join(homedir(), "Library", "Application Support", "Clicky", "agent");
const connectedServicesFilePath = path.join(homedir(), ".config", "clicky", "connectors.json");
const learnedConnectorToolsFilePath = process.env.CLICKY_CONNECTOR_TOOLS_FILE
  || path.join(homedir(), ".config", "clicky", "connector-tools.json");
const approvalsFilePath = process.env.CLICKY_APPROVALS_FILE
  || path.join(homedir(), ".config", "clicky", "approvals.jsonl");

// Each URL was checked to answer as an OAuth-protected MCP server (401 plus OAuth
// metadata). Services that move money other than Stripe's business tools are left out.
export const onlineServiceCatalog = [
  { id: "notion", name: "Notion", url: "https://mcp.notion.com/mcp" },
  { id: "linear", name: "Linear", url: "https://mcp.linear.app/mcp" },
  { id: "slack", name: "Slack", url: "https://mcp.slack.com/mcp" },
  { id: "asana", name: "Asana", url: "https://mcp.asana.com/v2/mcp" },
  { id: "atlassian", name: "Jira & Confluence", url: "https://mcp.atlassian.com/v1/mcp" },
  { id: "monday", name: "monday.com", url: "https://mcp.monday.com/mcp" },
  { id: "todoist", name: "Todoist", url: "https://ai.todoist.net/mcp" },
  { id: "figma", name: "Figma", url: "https://mcp.figma.com/mcp" },
  { id: "canva", name: "Canva", url: "https://mcp.canva.com/mcp" },
  { id: "box", name: "Box", url: "https://mcp.box.com" },
  { id: "webflow", name: "Webflow", url: "https://mcp.webflow.com/mcp" },
  { id: "vercel", name: "Vercel", url: "https://mcp.vercel.com" },
  { id: "sentry", name: "Sentry", url: "https://mcp.sentry.dev/mcp" },
  { id: "intercom", name: "Intercom", url: "https://mcp.intercom.com/mcp" },
  { id: "stripe", name: "Stripe", url: "https://mcp.stripe.com" },
];

// Always available: the agent scripts these through AppleScript or the browser tools.
export const builtInAppNames = [
  "Mail", "Calendar", "Reminders", "Notes", "Messages", "Music", "Finder",
  "Safari", "Shortcuts", "Calculator", "your browser",
];

// ---------- Connected-service tool risk ----------

// Every connected-service tool is placed in one of these classes. Only `read` may run
// in clicky-operator; the other classes need a single-use approval record.
export const connectedServiceToolRiskClass = Object.freeze({
  READ: "read",
  WRITE: "write",
  OUTWARD: "outward",
  DESTRUCTIVE: "destructive",
  FINANCIAL: "financial",
  UNKNOWN: "unknown",
});

// Read verbs are operations that only return data. `export`, `download` and
// `calculate` write a file or do arithmetic locally, but they do not change the
// connected service, so they stay readable.
const connectedServiceToolReadVerbNames = new Set([
  "search", "find", "list", "get", "read", "fetch", "query", "lookup", "retrieve",
  "describe", "view", "preview", "count", "check", "inspect", "show", "browse",
  "export", "download", "snapshot", "screenshot", "history", "status", "info",
  "details", "validate", "verify", "diff", "compare", "monitor", "watch", "poll",
  "ping", "health", "calculate", "estimate", "summarize", "summarise", "analyze",
  "analyse", "explain", "suggest", "autocomplete", "whoami", "self", "profile",
  "capabilities", "analytics", "filter", "sort", "group", "aggregate", "paginate",
  "render", "planner",
]);

// Write verbs change a service without necessarily sending anything to another person.
// They still need approval because the user's ask is the only thing that should cause
// a write, and the approval record binds the exact tool and arguments.
const connectedServiceToolWriteVerbNames = new Set([
  "create", "add", "update", "edit", "write", "insert", "append", "set", "apply",
  "assign", "mark", "copy", "duplicate", "import", "upload", "schedule", "deploy",
  "execute", "run", "invoke", "sync", "install", "uninstall", "enable", "disable",
  "configure", "generate", "make", "new", "put", "patch", "modify", "star", "unstar",
  "complete", "restore", "suspend", "activate", "deactivate", "promote", "demote",
  "block", "unblock", "follow", "unfollow", "setup", "convert", "draft", "save",
  "commit", "change", "rotate", "regenerate", "retry", "start", "stop", "pause",
  "resume", "restart", "lock", "unlock", "pin", "unpin", "favorite", "unfavorite",
  "toggle", "attach", "grant", "register", "label", "post", "forward",
]);

// Outward verbs send something to another person or service. These are the actions the
// prompt says to stop and ask about; the permission rules make that a hard stop.
const connectedServiceToolOutwardVerbNames = new Set([
  "send", "publish", "reply", "comment", "invite", "share", "message", "notify",
  "broadcast", "announce", "dm", "mention", "remind", "request", "submit", "approve",
  "reject", "accept", "decline", "react", "vote", "post", "forward",
]);

// Destructive verbs destroy or move the user's data. These need approval even when the
// tool also looks like a read, for example `search_and_delete`.
const connectedServiceToolDestructiveVerbNames = new Set([
  "delete", "remove", "archive", "trash", "purge", "destroy", "drop", "overwrite",
  "rename", "move", "clear", "empty", "merge", "replace", "revoke", "reset", "close",
  "cancel", "unassign", "unshare", "void", "expire",
]);

// Financial verbs move money. Financial nouns escalate a write to `financial` when the
// tool is clearly about money (`create_payment_link`, `send_money`), but a read verb
// still wins (`list_invoices` is a read).
const connectedServiceToolFinancialVerbNames = new Set([
  "pay", "refund", "charge", "transfer", "payout", "subscribe", "unsubscribe",
  "purchase", "buy", "checkout", "settle", "reimburse", "withdraw", "deposit",
  "bill", "invoice",
]);

const connectedServiceToolFinancialNounNames = new Set([
  "payment", "payments", "invoice", "invoices", "subscription", "subscriptions",
  "price", "prices", "customer", "customers", "order", "orders", "refund", "refunds",
  "charge", "charges", "transfer", "transfers", "payout", "payouts", "balance",
  "transaction", "transactions", "money", "funds", "card", "cards", "coupon",
  "coupons", "credit", "debit", "billing", "tax", "taxes", "currency", "dispute",
]);

// A risk verb followed by one of these is usually the object of a read:
// `get_import_status`, `get_send_history`, `get_transfer_details`. The classifier does
// not escalate those to a write.
const connectedServiceToolReadContextNounNames = new Set([
  "status", "state", "states", "settings", "setting", "details", "detail", "info",
  "information", "history", "log", "logs", "result", "results", "summary", "count",
  "metadata", "config", "configuration", "receipt", "receipts", "report", "reports",
  "stats", "statistics",
]);

// The curated risk verbs used by both the classifier (for a read verb followed by a
// write verb, such as `planner_create` or `list_upload`) and the provisional permission
// globs. It deliberately leaves out verbs that are usually nouns in read tool names
// (`list_comments`, `list_invoices`, `get_request_logs`, `list_mentions`) and the
// transport verbs `post`, `run` and `execute`. A write that starts with one of those
// does not match a read pattern anyway, so the fail-closed rule still stops it.
const connectedServiceToolRiskGlobVerbNames = new Set([
  // Changing data.
  "create", "add", "update", "edit", "write", "insert", "append", "set", "apply",
  "assign", "mark", "copy", "duplicate", "import", "upload", "complete", "restore",
  // Sending something to another person.
  "submit", "send", "publish", "reply", "share", "schedule", "deploy", "approve",
  "reject", "forward",
  // Destroying or moving the user's data.
  "delete", "remove", "archive", "trash", "move", "rename", "replace", "merge",
  "close", "cancel", "purge", "destroy", "revoke", "reset",
  // Money.
  "pay", "refund", "charge", "transfer", "purchase", "buy", "checkout",
]);

// These tokens mark an HTTP-style MCP tool name such as Notion's `API-post-search`.
// They are skipped when the classifier looks for the operation verb.
const connectedServiceToolTransportTokenNames = new Set([
  "api", "http", "https", "rest", "mcp", "rpc", "graphql", "v1", "v2", "v3",
]);

// A `post` followed by one of these is a read: Notion spells search and database
// queries as POST requests. A `post` followed by `status` is a status update, not a
// read, so `status` is deliberately absent.
const connectedServiceToolPostReadVerbNames = new Set([
  "search", "query", "list", "get", "find", "retrieve", "lookup", "read", "fetch",
  "count", "details", "info",
]);

// Structural nouns after `post` (Notion page and database writes) mean "create an
// object", not "send a post to people".
const connectedServiceToolPostWriteObjectNames = new Set([
  "page", "pages", "database", "databases", "block", "blocks", "file", "files",
  "row", "rows", "comment", "comments",
]);

const connectedServiceToolCompoundConnectorNames = new Set(["and", "then", "or", "plus", "amp"]);

// A service that only exists to move money is financial for every non-read tool. The
// class affects the approval UI (button-only), not whether the operator can call it.
const connectedServiceToolFinancialServiceIdentifiers = new Set(["stripe"]);

function splitToolNameIntoTokens(toolName) {
  return String(toolName)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[+&]/g, " and ")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((token) => token.toLowerCase());
}

function findTokenIndexes(tokens, tokenSet) {
  const matchingIndexes = [];
  tokens.forEach((token, tokenIndex) => {
    if (tokenSet.has(token)) matchingIndexes.push(tokenIndex);
  });
  return matchingIndexes;
}

function firstTokenIndexAfter(tokens, startIndex, tokenSet) {
  for (let tokenIndex = startIndex; tokenIndex < tokens.length; tokenIndex += 1) {
    if (tokenSet.has(tokens[tokenIndex])) return tokenIndex;
  }
  return -1;
}

const connectedServiceToolRiskSeverity = {
  [connectedServiceToolRiskClass.READ]: 0,
  [connectedServiceToolRiskClass.UNKNOWN]: 1,
  [connectedServiceToolRiskClass.WRITE]: 2,
  [connectedServiceToolRiskClass.OUTWARD]: 3,
  [connectedServiceToolRiskClass.FINANCIAL]: 4,
  [connectedServiceToolRiskClass.DESTRUCTIVE]: 5,
};

function classifyTokenSequence(tokens, serviceIdentifier) {
  // Skip transport prefixes such as `api` and `http` to find the real first verb.
  let primaryVerbIndex = -1;
  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    const token = tokens[tokenIndex];
    if (connectedServiceToolTransportTokenNames.has(token)) continue;
    if (
      connectedServiceToolReadVerbNames.has(token)
      || connectedServiceToolWriteVerbNames.has(token)
      || connectedServiceToolOutwardVerbNames.has(token)
      || connectedServiceToolDestructiveVerbNames.has(token)
      || connectedServiceToolFinancialVerbNames.has(token)
    ) {
      primaryVerbIndex = tokenIndex;
      break;
    }
  }

  const destructiveTokenIndexes = findTokenIndexes(tokens, connectedServiceToolDestructiveVerbNames);
  const outwardTokenIndexes = findTokenIndexes(tokens, connectedServiceToolOutwardVerbNames);
  const financialTokenIndexes = findTokenIndexes(tokens, connectedServiceToolFinancialVerbNames);
  const financialNounIndexes = findTokenIndexes(tokens, connectedServiceToolFinancialNounNames);

  // A destructive token anywhere in the name wins. This catches names such as
  // `undo_delete` even if their first verb reads.
  if (destructiveTokenIndexes.length > 0) {
    return { riskClass: connectedServiceToolRiskClass.DESTRUCTIVE, reason: "destructive_verb" };
  }

  if (primaryVerbIndex === -1) {
    // No operation verb. A bare `message`, `comment` or `payment` is still an action;
    // anything else (a noun such as `page` or `file`) is unknown and will be denied.
    if (outwardTokenIndexes.length > 0) {
      return { riskClass: connectedServiceToolRiskClass.OUTWARD, reason: "outward_noun_without_verb" };
    }
    if (financialTokenIndexes.length > 0) {
      return { riskClass: connectedServiceToolRiskClass.FINANCIAL, reason: "financial_verb_without_operation" };
    }
    if (connectedServiceToolFinancialServiceIdentifiers.has(serviceIdentifier)) {
      return { riskClass: connectedServiceToolRiskClass.FINANCIAL, reason: "financial_service_unknown_tool" };
    }
    return { riskClass: connectedServiceToolRiskClass.UNKNOWN, reason: "no_operation_verb" };
  }

  const primaryVerb = tokens[primaryVerbIndex];
  const nextToken = tokens[primaryVerbIndex + 1] || "";
  const tokenAfterNext = tokens[primaryVerbIndex + 2] || "";

  // Notion-style reads: `API-post-search` and `API-post-database-query` are reads even
  // though they use POST. `API-post-page` and `API-post-database` are writes.
  if (primaryVerb === "post" && connectedServiceToolPostReadVerbNames.has(nextToken)) {
    return { riskClass: connectedServiceToolRiskClass.READ, reason: "post_transport_read" };
  }
  if (primaryVerb === "post" && connectedServiceToolPostWriteObjectNames.has(nextToken)) {
    if (connectedServiceToolPostReadVerbNames.has(tokenAfterNext)) {
      return { riskClass: connectedServiceToolRiskClass.READ, reason: "post_transport_object_read" };
    }
    return { riskClass: connectedServiceToolRiskClass.WRITE, reason: "post_transport_write" };
  }

  // `run_query` and `execute_search` are reads; `run_command` is not.
  if (primaryVerb === "run" || primaryVerb === "execute") {
    const readVerbAfterRunIndex = firstTokenIndexAfter(tokens, primaryVerbIndex + 1, connectedServiceToolReadVerbNames);
    if (readVerbAfterRunIndex !== -1) {
      return { riskClass: connectedServiceToolRiskClass.READ, reason: "run_read_operation" };
    }
  }

  if (connectedServiceToolReadVerbNames.has(primaryVerb)) {
    // A read verb followed by a write verb is a write: `planner_create`, `list_upload`,
    // `get_send`. The curated risk set leaves out noun-like verbs so `list_comments`,
    // `get_message` and `list_invoices` stay reads.
    const laterRiskVerbTokens = tokens
      .slice(primaryVerbIndex + 1)
      .filter((token, laterTokenIndex) => {
        if (!connectedServiceToolRiskGlobVerbNames.has(token)) return false;
        const tokenAfterRiskVerb = tokens[primaryVerbIndex + laterTokenIndex + 2] || "";
        return !connectedServiceToolReadContextNounNames.has(tokenAfterRiskVerb);
      });
    if (laterRiskVerbTokens.length > 0) {
      let laterRiskClass = connectedServiceToolRiskClass.WRITE;
      for (const laterRiskVerbToken of laterRiskVerbTokens) {
        if (connectedServiceToolFinancialVerbNames.has(laterRiskVerbToken)) {
          laterRiskClass = connectedServiceToolRiskClass.FINANCIAL;
        } else if (
          connectedServiceToolOutwardVerbNames.has(laterRiskVerbToken)
          && connectedServiceToolRiskSeverity[connectedServiceToolRiskClass.OUTWARD]
            > connectedServiceToolRiskSeverity[laterRiskClass]
        ) {
          laterRiskClass = connectedServiceToolRiskClass.OUTWARD;
        }
      }
      if (financialNounIndexes.length > 0 && laterRiskClass !== connectedServiceToolRiskClass.FINANCIAL) {
        laterRiskClass = connectedServiceToolRiskClass.FINANCIAL;
      }
      if (
        laterRiskClass !== connectedServiceToolRiskClass.FINANCIAL
        && connectedServiceToolFinancialServiceIdentifiers.has(serviceIdentifier)
      ) {
        laterRiskClass = connectedServiceToolRiskClass.FINANCIAL;
      }
      return { riskClass: laterRiskClass, reason: "read_verb_followed_by_write" };
    }
    return { riskClass: connectedServiceToolRiskClass.READ, reason: "read_verb" };
  }

  // From here the primary verb writes. Escalate in order of severity.
  const isWrite = connectedServiceToolWriteVerbNames.has(primaryVerb);
  const isOutward = connectedServiceToolOutwardVerbNames.has(primaryVerb);
  const isFinancial = connectedServiceToolFinancialVerbNames.has(primaryVerb);
  const hasFinancialNoun = financialNounIndexes.length > 0;

  if (isFinancial || (isWrite && hasFinancialNoun) || (isOutward && hasFinancialNoun)) {
    return { riskClass: connectedServiceToolRiskClass.FINANCIAL, reason: "financial_operation" };
  }
  if (isOutward || outwardTokenIndexes.length > 0) {
    return { riskClass: connectedServiceToolRiskClass.OUTWARD, reason: "outward_operation" };
  }
  if (isWrite) {
    if (connectedServiceToolFinancialServiceIdentifiers.has(serviceIdentifier)) {
      return { riskClass: connectedServiceToolRiskClass.FINANCIAL, reason: "financial_service_write" };
    }
    return { riskClass: connectedServiceToolRiskClass.WRITE, reason: "write_operation" };
  }

  return { riskClass: connectedServiceToolRiskClass.UNKNOWN, reason: "unrecognized_operation" };
}

// Returns { riskClass, reason }. `readOnlyHint` and `destructiveHint` are the MCP tool
// annotations when the caller has them; they are the strongest signal. A destructive
// annotation wins over a read-only annotation if a server sets both.
export function classifyConnectedServiceTool(toolName, options = {}) {
  const {
    serviceIdentifier = "",
    readOnlyHint = undefined,
    destructiveHint = undefined,
  } = options;

  if (destructiveHint === true) {
    return { riskClass: connectedServiceToolRiskClass.DESTRUCTIVE, reason: "destructive_annotation" };
  }
  if (readOnlyHint === true) {
    return { riskClass: connectedServiceToolRiskClass.READ, reason: "read_only_annotation" };
  }

  const tokens = splitToolNameIntoTokens(toolName);
  if (tokens.length === 0) {
    return { riskClass: connectedServiceToolRiskClass.UNKNOWN, reason: "empty_tool_name" };
  }

  // `get_or_create`, `search_and_delete`, `create_invoice_and_search`: split on the
  // connector and take the highest-risk segment. `get_updated_page` has no connector,
  // so its read verb still wins.
  const tokenSegments = [];
  let segmentStartIndex = 0;
  tokens.forEach((token, tokenIndex) => {
    if (!connectedServiceToolCompoundConnectorNames.has(token)) return;
    tokenSegments.push(tokens.slice(segmentStartIndex, tokenIndex));
    segmentStartIndex = tokenIndex + 1;
  });
  tokenSegments.push(tokens.slice(segmentStartIndex));

  let highestRiskClassification = null;
  for (const tokenSegment of tokenSegments) {
    if (tokenSegment.length === 0) continue;
    const segmentClassification = classifyTokenSequence(tokenSegment, serviceIdentifier);
    if (
      highestRiskClassification === null
      || connectedServiceToolRiskSeverity[segmentClassification.riskClass]
        > connectedServiceToolRiskSeverity[highestRiskClassification.riskClass]
    ) {
      highestRiskClassification = segmentClassification;
    }
  }

  return highestRiskClassification || { riskClass: connectedServiceToolRiskClass.UNKNOWN, reason: "empty_tool_name" };
}

// Convenience for callers that only need the class string.
export function classifyConnectedServiceToolRisk(toolName, options = {}) {
  return classifyConnectedServiceTool(toolName, options).riskClass;
}

// ---------- Permission rules for the operator ----------

// opencode's MCP permission action is `<server>_<tool>`. Both parts keep letters,
// digits, `_` and `-`; every other character becomes `_`. Match that exactly so an
// exact rule cannot miss because of a slash or space in a tool name.
function normalizeToolActionPart(toolName) {
  return String(toolName).replace(/[^A-Za-z0-9_-]/g, "_");
}

function connectedServiceToolAction(serviceIdentifier, toolName) {
  // The caller passes the tool name exactly as the MCP server reports it. opencode
  // always prepends the server name, even when the tool name already starts with it:
  // Stripe's `stripe_api_read` becomes `stripe_stripe_api_read`. Do not strip a
  // matching prefix here or that real action would never match.
  return `${normalizeToolActionPart(serviceIdentifier)}_${normalizeToolActionPart(toolName)}`;
}

function titleCaseWord(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function caseVariantsOfVerb(verb) {
  return [...new Set([verb, titleCaseWord(verb), verb.toUpperCase()])];
}

// Provisional read patterns let the operator read a connected service before its exact
// tool names have been learned. The action is `<server>_<tool>`, so a read verb in a
// token position is `*_list*` or `*-search*`. A name without a read-verb token never
// matches, and the per-service fail-closed rule above keeps it denied.
//
// These patterns are shared by every connected service, which keeps the generated
// config small (about 300 rules instead of 24,000).
function buildSharedReadPermissionPatterns() {
  const patterns = [];
  for (const readVerbName of connectedServiceToolReadVerbNames) {
    for (const verbVariant of caseVariantsOfVerb(readVerbName)) {
      patterns.push(`*_${verbVariant}*`);
      patterns.push(`*-${verbVariant}*`);
    }
  }
  return patterns;
}

// Risk patterns undo a provisional read allow when the same name also contains a write
// verb, for example `create_search_index`, `search_and_delete`, or `get_or_create`.
// They require the verb to be a whole token: `*_update_*`, `*_update-*`, `*_update`.
// That is deliberately stricter than `*update*`, which would also match the adjective
// `updated` and deny the reader `get_updated_page`.
function buildSharedRiskPermissionPatterns() {
  const patterns = [];
  for (const riskVerbName of connectedServiceToolRiskGlobVerbNames) {
    for (const verbVariant of caseVariantsOfVerb(riskVerbName)) {
      patterns.push(`*_${verbVariant}_*`);
      patterns.push(`*_${verbVariant}-*`);
      patterns.push(`*_${verbVariant}`);
      patterns.push(`*-${verbVariant}_*`);
      patterns.push(`*-${verbVariant}-*`);
      patterns.push(`*-${verbVariant}`);
    }
  }
  return patterns;
}

// A compound name can hide a write after a read (`email_and_search`,
// `post_and_search`). Without the exact catalog the proxy cannot know what the first
// segment does, so the provisional rules deny compound names as a whole. A learned
// read tool with a connector in its name still wins through its exact allow rule.
function buildSharedCompoundConnectorRiskPatterns() {
  const patterns = [];
  for (const connectorName of ["and", "or", "then", "plus"]) {
    for (const verbVariant of caseVariantsOfVerb(connectorName)) {
      patterns.push(`*_${verbVariant}_*`);
      patterns.push(`*_${verbVariant}-*`);
      patterns.push(`*_${verbVariant}`);
      patterns.push(`*-${verbVariant}_*`);
      patterns.push(`*-${verbVariant}-*`);
      patterns.push(`*-${verbVariant}`);
    }
  }
  return patterns;
}

const sharedReadPermissionPatterns = buildSharedReadPermissionPatterns();
const sharedRiskPermissionPatterns = [
  ...buildSharedRiskPermissionPatterns(),
  ...buildSharedCompoundConnectorRiskPatterns(),
];

function normalizeKnownConnectedServiceTools(knownTools) {
  const normalizedToolsByAction = new Map();
  for (const knownTool of Array.isArray(knownTools) ? knownTools : []) {
    const toolRecord = typeof knownTool === "string"
      ? { toolName: knownTool }
      : knownTool;
    if (!toolRecord?.toolName) continue;
    const normalizedToolName = normalizeToolActionPart(toolRecord.toolName);
    normalizedToolsByAction.set(normalizedToolName, {
      toolName: toolRecord.toolName,
      normalizedToolName,
      readOnlyHint: toolRecord.readOnlyHint,
      destructiveHint: toolRecord.destructiveHint,
    });
  }
  return [...normalizedToolsByAction.values()];
}

function denyPermissionRule(action, resource = "*") {
  return { action, resource, effect: "deny" };
}

function allowPermissionRule(action, resource = "*") {
  return { action, resource, effect: "allow" };
}

// Builds the ordered rules for one or more connected services. The order matters:
// opencode uses the LAST matching rule, so each later block is a deliberate exception
// to the one before it.
//
//   1. deny   <server>_*                  fail closed for every tool of each service
//   2. allow  *_<read verb>*              provisional readers while a catalog is empty
//   3. deny   *_<write verb>_*            a read/write compound name is a write
//   4. allow  <server>_<exact read tool>  the learned or documented readers
//   5. deny   <server>_<exact other tool> explicit deny for every known non-reader
export function buildConnectedServicesPermissionRules(knownToolsByServiceIdentifier) {
  const connectedServiceEntries = Object.entries(knownToolsByServiceIdentifier);
  if (connectedServiceEntries.length === 0) return [];

  const failClosedRules = [];
  const knownReadRules = [];
  const knownNonReadRules = [];

  for (const [serviceIdentifier, knownTools] of connectedServiceEntries) {
    const normalizedServiceIdentifier = normalizeToolActionPart(serviceIdentifier);
    failClosedRules.push(denyPermissionRule(`${normalizedServiceIdentifier}_*`));

    for (const knownTool of normalizeKnownConnectedServiceTools(knownTools)) {
      const toolAction = connectedServiceToolAction(normalizedServiceIdentifier, knownTool.normalizedToolName);
      // Classify the original spelling: `get+create` must keep its compound connector.
      // The normalized name is only for the permission action that opencode matches.
      const classification = classifyConnectedServiceTool(knownTool.toolName, {
        serviceIdentifier: normalizedServiceIdentifier,
        readOnlyHint: knownTool.readOnlyHint,
        destructiveHint: knownTool.destructiveHint,
      });
      if (classification.riskClass === connectedServiceToolRiskClass.READ) {
        knownReadRules.push(allowPermissionRule(toolAction));
      } else {
        knownNonReadRules.push(denyPermissionRule(toolAction));
      }
    }
  }

  return [
    ...failClosedRules,
    ...sharedReadPermissionPatterns.map((pattern) => allowPermissionRule(pattern)),
    ...sharedRiskPermissionPatterns.map((pattern) => denyPermissionRule(pattern)),
    ...knownReadRules,
    ...knownNonReadRules,
  ];
}

// Convenience for tests and for one-service callers.
export function buildConnectedServicePermissionRules(serviceIdentifier, knownTools = []) {
  return buildConnectedServicesPermissionRules({ [serviceIdentifier]: knownTools });
}

// ---------- Learned tool catalog ----------

// A few real names are known before a service is connected. Stripe publishes its tool
// list (docs.stripe.com/mcp); the Notion and Linear names below come from the earlier
// analysis in docs/parity/09-connectors-skills.md. They are seeds, not a promise: a
// wrong name is harmless because the per-service fail-closed rule still denies every
// tool that is not explicitly allowed, and a live learned name overrides a seed.
const documentedConnectedServiceToolCatalog = Object.freeze({
  notion: [
    { toolName: "API-post-search", readOnlyHint: true },
    { toolName: "API-get-comments", readOnlyHint: true },
    { toolName: "API-post-page" },
    { toolName: "API-patch-page" },
    { toolName: "API-create-page" },
    { toolName: "API-create-comment" },
    { toolName: "API-send-email" },
    { toolName: "API_SEND_EMAIL" },
  ],
  linear: [
    { toolName: "create_issue" },
  ],
  stripe: [
    { toolName: "stripe_api_read", readOnlyHint: true },
    { toolName: "stripe_api_search", readOnlyHint: true },
    { toolName: "stripe_api_details", readOnlyHint: true },
    { toolName: "get_stripe_account_info", readOnlyHint: true },
    { toolName: "stripe_analytics", readOnlyHint: true },
    { toolName: "stripe_directory_search", readOnlyHint: true },
    { toolName: "get_balance_summary", readOnlyHint: true },
    { toolName: "search_stripe_documentation", readOnlyHint: true },
    { toolName: "stripe_api_write" },
    { toolName: "stripe_implementation_planner" },
    { toolName: "atlas_company_formation" },
    { toolName: "convert_currency" },
    { toolName: "send_money" },
    { toolName: "setup_recipient" },
    { toolName: "transfer_money" },
    { toolName: "send_stripe_feedback" },
  ],
});

// opencode currently exposes MCP tool names only to the model, not through its HTTP
// API (GET /api/mcp returns server names and statuses). The proxy can record a name it
// sees in an opencode tool event here; the next config write turns it into an exact
// allow or deny rule. Until a name is recorded, the provisional rules above apply.
let learnedCatalogOperationQueue = Promise.resolve();

function runLearnedCatalogOperation(operation) {
  const queuedOperation = learnedCatalogOperationQueue.then(operation, operation);
  learnedCatalogOperationQueue = queuedOperation.catch(() => {});
  return queuedOperation;
}

async function readLearnedConnectorToolsFile() {
  try {
    const savedCatalog = JSON.parse(await readFile(learnedConnectorToolsFilePath, "utf8"));
    return savedCatalog && typeof savedCatalog === "object" && !Array.isArray(savedCatalog)
      ? savedCatalog
      : { version: 1, services: {} };
  } catch {
    return { version: 1, services: {} };
  }
}

async function writeLearnedConnectorToolsFile(learnedCatalog) {
  await mkdir(path.dirname(learnedConnectorToolsFilePath), { recursive: true, mode: 0o700 });
  const temporaryFilePath = `${learnedConnectorToolsFilePath}.tmp-${process.pid}`;
  await writeFile(temporaryFilePath, JSON.stringify(learnedCatalog, null, 2), { mode: 0o600 });
  await chmod(temporaryFilePath, 0o600);
  await rename(temporaryFilePath, learnedConnectorToolsFilePath);
  await chmod(learnedConnectorToolsFilePath, 0o600);
}

export async function readLearnedConnectedServiceTools(serviceIdentifier) {
  const learnedCatalog = await readLearnedConnectorToolsFile();
  const learnedTools = learnedCatalog.services?.[serviceIdentifier]?.tools;
  return Array.isArray(learnedTools) ? learnedTools : [];
}

// Adds real tool names (optionally with MCP annotations) for a connected service.
// Accepts strings or { toolName, readOnlyHint, destructiveHint } objects. Called by the
// proxy when it observes a tool event; safe to call repeatedly.
export async function recordConnectedServiceToolNames(serviceIdentifier, tools) {
  const incomingTools = normalizeKnownConnectedServiceTools(tools);
  if (incomingTools.length === 0) return [];

  return runLearnedCatalogOperation(async () => {
    const learnedCatalog = await readLearnedConnectorToolsFile();
    learnedCatalog.version = 1;
    learnedCatalog.services ||= {};
    const serviceRecord = learnedCatalog.services[serviceIdentifier] || { tools: [] };
    const mergedToolsByAction = new Map();
    for (const existingTool of serviceRecord.tools || []) {
      const normalizedExistingTool = normalizeKnownConnectedServiceTools([existingTool])[0];
      if (normalizedExistingTool) mergedToolsByAction.set(normalizedExistingTool.normalizedToolName, existingTool);
    }
    for (const incomingTool of incomingTools) {
      mergedToolsByAction.set(incomingTool.normalizedToolName, {
        toolName: incomingTool.toolName,
        ...(incomingTool.readOnlyHint === undefined ? {} : { readOnlyHint: incomingTool.readOnlyHint }),
        ...(incomingTool.destructiveHint === undefined ? {} : { destructiveHint: incomingTool.destructiveHint }),
      });
    }
    learnedCatalog.services[serviceIdentifier] = {
      tools: [...mergedToolsByAction.values()],
      updatedAt: new Date().toISOString(),
    };
    await writeLearnedConnectorToolsFile(learnedCatalog);
    return learnedCatalog.services[serviceIdentifier].tools;
  });
}

// Convenience for the proxy's opencode event stream: pass the exposed action such as
// `notion_API-send-email`, or the server name and the tool name separately.
export async function recordObservedConnectedServiceToolAction(exposedToolAction, options = {}) {
  const exposedActionText = String(exposedToolAction || "");
  const knownServerIdentifiers = onlineServiceCatalog
    .map((service) => service.id)
    .sort((left, right) => right.length - left.length);
  const serverIdentifier = options.serviceIdentifier
    || knownServerIdentifiers.find((candidate) => exposedActionText.startsWith(`${candidate}_`));
  if (!serverIdentifier) return [];
  const toolName = options.toolName || exposedActionText.slice(serverIdentifier.length + 1);
  if (!toolName) return [];
  return recordConnectedServiceToolNames(serverIdentifier, [{
    toolName,
    readOnlyHint: options.readOnlyHint,
    destructiveHint: options.destructiveHint,
  }]);
}

function mergeKnownToolLists(...toolLists) {
  const toolsByNormalizedName = new Map();
  for (const toolList of toolLists) {
    for (const tool of Array.isArray(toolList) ? toolList : []) {
      const toolRecord = typeof tool === "string" ? { toolName: tool } : tool;
      if (!toolRecord?.toolName) continue;
      // A later list (the learned catalog) overrides an earlier seed with the same name.
      toolsByNormalizedName.set(normalizeToolActionPart(toolRecord.toolName), toolRecord);
    }
  }
  return [...toolsByNormalizedName.values()];
}

async function readKnownConnectedServiceTools(connectedServiceIdentifiers) {
  const learnedCatalog = await readLearnedConnectorToolsFile();
  return Object.fromEntries(connectedServiceIdentifiers.map((serviceIdentifier) => [
    serviceIdentifier,
    mergeKnownToolLists(
      documentedConnectedServiceToolCatalog[serviceIdentifier] || [],
      learnedCatalog.services?.[serviceIdentifier]?.tools || [],
    ),
  ]));
}

// ---------- Single-use approval records ----------

// One approval names the exact opencode tool action and a digest of the exact
// arguments. It is valid for one call within five minutes and is consumed by the call
// that matches both. The file is append-only JSONL so every decision is auditable.
export const connectedServiceToolApprovalValidityMilliseconds = 5 * 60 * 1000;

const approvalRecordType = Object.freeze({
  APPROVAL: "approval",
  CONSUMPTION: "consumption",
  DENIAL: "denial",
});

let approvalFileOperationQueue = Promise.resolve();

function runApprovalFileOperation(operation) {
  // The proxy is one process. Serializing read-modify-append operations here prevents
  // two simultaneous approvals from both claiming the same record.
  const queuedOperation = approvalFileOperationQueue.then(operation, operation);
  approvalFileOperationQueue = queuedOperation.catch(() => {});
  return queuedOperation;
}

function stableJsonValue(value) {
  if (Array.isArray(value)) return value.map(stableJsonValue);
  if (value && typeof value === "object") {
    const stableObject = {};
    for (const objectKey of Object.keys(value).sort()) {
      if (value[objectKey] === undefined) continue;
      stableObject[objectKey] = stableJsonValue(value[objectKey]);
    }
    return stableObject;
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}

export function computeToolArgumentsDigest(toolArguments) {
  const stableArgumentsText = JSON.stringify(stableJsonValue(toolArguments ?? {}));
  return `sha256:${createHash("sha256").update(stableArgumentsText).digest("hex")}`;
}

// A short human-readable summary for the approval card. It only reads an allowlist of
// fields, so a token or a whole email body never lands in the audit file.
export function summarizeToolArgumentsForApproval(toolArguments) {
  const summaryFields = [
    "to", "recipients", "cc", "bcc", "subject", "title", "name", "amount",
    "currency", "path", "file", "channel", "recipient", "query",
  ];
  const summaryParts = [];
  const argumentsObject = toolArguments && typeof toolArguments === "object" ? toolArguments : {};
  for (const fieldName of summaryFields) {
    const fieldValue = argumentsObject[fieldName];
    if (fieldValue === undefined || fieldValue === null || fieldValue === "") continue;
    const fieldText = Array.isArray(fieldValue) ? fieldValue.join(", ") : String(fieldValue);
    summaryParts.push(`${fieldName}=${fieldText.slice(0, 80)}`);
    if (summaryParts.length >= 5) break;
  }
  return summaryParts.join("; ").slice(0, 240);
}

async function readApprovalRecords() {
  try {
    const approvalFileText = await readFile(approvalsFilePath, "utf8");
    // Repair a file created by an older version without failing the read.
    chmod(approvalsFilePath, 0o600).catch(() => {});
    return approvalFileText.split("\n").filter(Boolean).flatMap((line) => {
      try {
        const approvalRecord = JSON.parse(line);
        if (!approvalRecord || typeof approvalRecord !== "object") return [];
        if (typeof approvalRecord.id !== "string" || !approvalRecord.recordType) return [];
        return [approvalRecord];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

async function appendApprovalRecord(approvalRecord) {
  await mkdir(path.dirname(approvalsFilePath), { recursive: true, mode: 0o700 });
  // fsync the line before returning: a consumption that is still in the page cache
  // when the machine crashes would come back as a pending approval.
  const approvalFileHandle = await open(approvalsFilePath, "a", 0o600);
  try {
    await approvalFileHandle.writeFile(`${JSON.stringify(approvalRecord)}\n`);
    await approvalFileHandle.sync();
  } finally {
    await approvalFileHandle.close();
  }
  await chmod(approvalsFilePath, 0o600);
}

// Collapses the append-only records into the current state of each approval.
function deriveApprovalStates(approvalRecords) {
  const stateByApprovalID = new Map();
  for (const approvalRecord of approvalRecords) {
    if (approvalRecord.recordType === approvalRecordType.APPROVAL) {
      stateByApprovalID.set(approvalRecord.id, {
        ...approvalRecord,
        status: "pending",
        consumedAt: "",
        deniedAt: "",
        denialReason: "",
      });
      continue;
    }
    const existingState = stateByApprovalID.get(approvalRecord.id);
    if (!existingState) continue;
    if (approvalRecord.recordType === approvalRecordType.CONSUMPTION) {
      existingState.status = "consumed";
      existingState.consumedAt = approvalRecord.consumedAt || approvalRecord.at || "";
    } else if (approvalRecord.recordType === approvalRecordType.DENIAL) {
      existingState.status = "denied";
      existingState.deniedAt = approvalRecord.deniedAt || approvalRecord.at || "";
      existingState.denialReason = approvalRecord.reason || "";
    }
  }
  const currentTime = Date.now();
  for (const approvalState of stateByApprovalID.values()) {
    if (approvalState.status !== "pending") continue;
    const expiresAtMilliseconds = Date.parse(approvalState.expiresAt);
    // A malformed or missing expiry fails closed rather than staying usable forever.
    if (!Number.isFinite(expiresAtMilliseconds) || expiresAtMilliseconds <= currentTime) {
      approvalState.status = "expired";
    }
  }
  return [...stateByApprovalID.values()];
}

export async function createConnectedServiceToolApproval({
  toolName,
  toolArguments = {},
  riskClass = "",
  lane = "operator",
  sessionID = "",
  question = "",
}) {
  if (!toolName || typeof toolName !== "string") {
    throw new Error("An approval needs the exact opencode tool action, such as notion_API-send-email");
  }
  return runApprovalFileOperation(async () => {
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + connectedServiceToolApprovalValidityMilliseconds);
    const toolServiceIdentifier = onlineServiceCatalog
      .map((service) => service.id)
      .find((serviceIdentifier) => toolName.startsWith(`${serviceIdentifier}_`)) || "";
    const approvalRecord = {
      recordType: approvalRecordType.APPROVAL,
      id: `apr_${randomUUID().replaceAll("-", "")}`,
      toolName,
      riskClass: riskClass || classifyConnectedServiceToolRisk(toolName, { serviceIdentifier: toolServiceIdentifier }),
      argumentsDigest: computeToolArgumentsDigest(toolArguments),
      argumentsSummary: summarizeToolArgumentsForApproval(toolArguments),
      lane,
      sessionID,
      question: String(question || "").slice(0, 300),
      status: "pending",
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
    await appendApprovalRecord(approvalRecord);
    return approvalRecord;
  });
}

export async function consumeConnectedServiceToolApproval({ approvalID, toolName, toolArguments = {} }) {
  if (!approvalID) return { approved: false, reason: "missing_approval_id" };
  return runApprovalFileOperation(async () => {
    const approvalStates = deriveApprovalStates(await readApprovalRecords());
    const approvalState = approvalStates.find((state) => state.id === approvalID);
    if (!approvalState) return { approved: false, reason: "not_found" };
    if (approvalState.status === "consumed") return { approved: false, reason: "already_used", approval: approvalState };
    if (approvalState.status === "denied") return { approved: false, reason: "denied", approval: approvalState };
    if (approvalState.status === "expired") return { approved: false, reason: "expired", approval: approvalState };
    if (approvalState.toolName !== toolName) {
      return { approved: false, reason: "tool_name_mismatch", approval: approvalState };
    }
    const argumentsDigest = computeToolArgumentsDigest(toolArguments);
    if (approvalState.argumentsDigest !== argumentsDigest) {
      return { approved: false, reason: "arguments_mismatch", approval: approvalState };
    }
    const consumedAt = new Date().toISOString();
    await appendApprovalRecord({
      recordType: approvalRecordType.CONSUMPTION,
      id: approvalState.id,
      toolName: approvalState.toolName,
      argumentsDigest,
      consumedAt,
    });
    return {
      approved: true,
      reason: "consumed",
      approval: { ...approvalState, status: "consumed", consumedAt },
    };
  });
}

export async function denyConnectedServiceToolApproval({ approvalID, reason = "denied_by_user" }) {
  if (!approvalID) return { denied: false, reason: "missing_approval_id" };
  return runApprovalFileOperation(async () => {
    const approvalStates = deriveApprovalStates(await readApprovalRecords());
    const approvalState = approvalStates.find((state) => state.id === approvalID);
    if (!approvalState) return { denied: false, reason: "not_found" };
    if (approvalState.status !== "pending") {
      return { denied: false, reason: `already_${approvalState.status}`, approval: approvalState };
    }
    const deniedAt = new Date().toISOString();
    await appendApprovalRecord({
      recordType: approvalRecordType.DENIAL,
      id: approvalState.id,
      toolName: approvalState.toolName,
      reason,
      deniedAt,
    });
    return { denied: true, approval: { ...approvalState, status: "denied", deniedAt, denialReason: reason } };
  });
}

export async function listConnectedServiceToolApprovals() {
  return runApprovalFileOperation(async () => deriveApprovalStates(await readApprovalRecords()));
}

// ---------- Connected-service list ----------

async function readConnectedServiceIdentifiers() {
  try {
    const savedConnections = JSON.parse(await readFile(connectedServicesFilePath, "utf8"));
    const knownServiceIdentifiers = new Set(onlineServiceCatalog.map((service) => service.id));
    return (savedConnections.connected || []).filter((serviceIdentifier) => knownServiceIdentifiers.has(serviceIdentifier));
  } catch {
    return [];
  }
}

async function saveConnectedServiceIdentifiers(connectedServiceIdentifiers) {
  await mkdir(path.dirname(connectedServicesFilePath), { recursive: true });
  await writeFile(connectedServicesFilePath, JSON.stringify({ connected: [...new Set(connectedServiceIdentifiers)] }, null, 2), { mode: 0o600 });
  await chmod(connectedServicesFilePath, 0o600);
}

// ---------- Agent workspace config ----------

function removeJsonComments(jsoncText) {
  // The repo config only uses whole-line // comments, which keeps this simple and safe.
  return jsoncText.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
}

let agentWorkspaceConfigWriteQueue = Promise.resolve();

// Writes the workspace config and returns its folder. Called at proxy start and
// whenever the user connects or disconnects a service.
export function writeAgentWorkspaceConfig() {
  // Two connect/disconnect calls can arrive together. Serialize them so they never
  // fight over the same temporary path or rename an older config over a newer one.
  const queuedWrite = agentWorkspaceConfigWriteQueue.then(
    writeAgentWorkspaceConfigInternal,
    writeAgentWorkspaceConfigInternal,
  );
  agentWorkspaceConfigWriteQueue = queuedWrite.catch(() => {});
  return queuedWrite;
}

async function writeAgentWorkspaceConfigInternal() {
  const repositoryAgentConfig = JSON.parse(removeJsonComments(await readFile(repositoryAgentConfigPath, "utf8")));
  const operatorAgentDefinition = repositoryAgentConfig.agents["clicky-operator"];
  const plannerAgentDefinition = repositoryAgentConfig.agents["clicky-planner"];
  const developerAgentDefinition = repositoryAgentConfig.agents["clicky-developer"];
  const connectedServiceIdentifiers = await readConnectedServiceIdentifiers();
  const knownToolsByServiceIdentifier = await readKnownConnectedServiceTools(connectedServiceIdentifiers);

  const connectedServicePermissionRules = buildConnectedServicesPermissionRules(knownToolsByServiceIdentifier);

  // The built-in `general` and `build` subagents inherit the workspace MCP servers but
  // not the operator's rules. If the operator could delegate, it could hand a send to an
  // ungated agent. Denying `subagent` for all four workspace agents closes that path;
  // none of their prompts needs to delegate.
  const agentDelegationDenyRules = [{ action: "subagent", resource: "*", effect: "deny" }];

  const workspaceConfig = {
    $schema: "https://opencode.ai/config.json",
    agents: {
      "clicky-operator": {
        ...operatorAgentDefinition,
        // Last matching rule wins, so these come after the repo's allow-all and shell denies.
        permissions: [
          ...operatorAgentDefinition.permissions,
          ...connectedServicePermissionRules,
          ...agentDelegationDenyRules,
        ],
      },
      "clicky-operator-confirmed": {
        ...operatorAgentDefinition,
        description: "Dude's agent, continuing a task after the user approved one exact connected-app action",
        permissions: [...operatorAgentDefinition.permissions, ...agentDelegationDenyRules],
      },
      // Software work (clicky-agent.mjs "dev lane"): planner is read-only, developer builds
      // after the user approves. Neither may call a connected service's non-read tools.
      "clicky-planner": {
        ...plannerAgentDefinition,
        permissions: [
          ...plannerAgentDefinition.permissions,
          ...connectedServicePermissionRules,
          ...agentDelegationDenyRules,
        ],
      },
      "clicky-developer": {
        ...developerAgentDefinition,
        permissions: [
          ...developerAgentDefinition.permissions,
          ...connectedServicePermissionRules,
          ...agentDelegationDenyRules,
        ],
      },
    },
    mcp: {
      servers: Object.fromEntries(onlineServiceCatalog
        .filter((service) => connectedServiceIdentifiers.includes(service.id))
        .map((service) => [service.id, { type: "remote", url: service.url }])),
    },
  };

  await mkdir(agentWorkspaceDirectory, { recursive: true, mode: 0o700 });
  const generatedFileHeader = "// Written by the Dude proxy (clicky-connectors.mjs) on every start. Edit\n// local-proxy/agent/opencode.jsonc in the repo instead.\n";
  // Atomic and owner-only: a half-written config would leave the agent with no
  // permission rules at all, and the file names every connected service.
  const agentConfigPath = path.join(agentWorkspaceDirectory, "opencode.jsonc");
  const temporaryAgentConfigPath = agentConfigPath + ".tmp-" + process.pid;
  await writeFile(temporaryAgentConfigPath, generatedFileHeader + JSON.stringify(workspaceConfig, null, 2), { mode: 0o600 });
  await chmod(temporaryAgentConfigPath, 0o600);
  await rename(temporaryAgentConfigPath, agentConfigPath);
  await chmod(agentConfigPath, 0o600);
  return agentWorkspaceDirectory;
}

// ---------- opencode commands ----------

function runOpencodeInWorkspace(argumentList, { waitForExit = true } = {}) {
  return new Promise((resolve) => {
    const opencodeProcess = spawn("opencode", argumentList, {
      cwd: agentWorkspaceDirectory,
      env: { ...process.env, PWD: agentWorkspaceDirectory },
      stdio: ["ignore", "pipe", "pipe"],
      detached: !waitForExit,
    });
    let combinedOutput = "";
    opencodeProcess.stdout.on("data", (outputChunk) => { combinedOutput += outputChunk; });
    opencodeProcess.stderr.on("data", (outputChunk) => { combinedOutput += outputChunk; });
    if (!waitForExit) {
      opencodeProcess.unref();
      resolve("");
      return;
    }
    opencodeProcess.on("close", () => resolve(combinedOutput));
    opencodeProcess.on("error", (error) => resolve(String(error.message)));
  });
}

// Status of every catalog service: "connected", "needs sign-in", "failed" or "not connected".
export async function listConnectors() {
  const connectedServiceIdentifiers = await readConnectedServiceIdentifiers();
  const statusByServiceIdentifier = {};
  if (connectedServiceIdentifiers.length > 0) {
    let mcpListOutput = await runOpencodeInWorkspace(["mcp", "list"]);
    // opencode's background service answers this before it has read a new or changed
    // folder config; asking again a moment later gets the real list.
    if (/No MCP servers configured/i.test(mcpListOutput)) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      mcpListOutput = await runOpencodeInWorkspace(["mcp", "list"]);
    }
    for (const outputLine of mcpListOutput.split("\n")) {
      const statusMatch = outputLine.trim().match(/^\S+\s+(\S+)\s+(.+)$/);
      if (!statusMatch) continue;
      const [, serverName, statusText] = statusMatch;
      if (/connected/i.test(statusText)) statusByServiceIdentifier[serverName] = "connected";
      else if (/auth/i.test(statusText)) statusByServiceIdentifier[serverName] = "needs sign-in";
      else statusByServiceIdentifier[serverName] = "failed";
    }
  }
  return {
    services: onlineServiceCatalog.map((service) => ({
      id: service.id,
      name: service.name,
      status: connectedServiceIdentifiers.includes(service.id)
        ? (statusByServiceIdentifier[service.id] || "needs sign-in")
        : "not connected",
    })),
    builtInApps: builtInAppNames,
  };
}

// Adds the service and opens its sign-in page in the browser. Signing in is the user's step.
export async function connectConnector(serviceIdentifier) {
  if (!onlineServiceCatalog.some((service) => service.id === serviceIdentifier)) {
    throw new Error(`Unknown service: ${serviceIdentifier}`);
  }
  await saveConnectedServiceIdentifiers([...(await readConnectedServiceIdentifiers()), serviceIdentifier]);
  await writeAgentWorkspaceConfig();
  await runOpencodeInWorkspace(["mcp", "auth", serviceIdentifier], { waitForExit: false });
  return { status: "sign-in opened in your browser" };
}

export async function disconnectConnector(serviceIdentifier) {
  await runOpencodeInWorkspace(["mcp", "logout", serviceIdentifier]);
  const remainingServiceIdentifiers = (await readConnectedServiceIdentifiers()).filter((connectedIdentifier) => connectedIdentifier !== serviceIdentifier);
  await saveConnectedServiceIdentifiers(remainingServiceIdentifiers);
  await writeAgentWorkspaceConfig();
  return { status: "disconnected" };
}
