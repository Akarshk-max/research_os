"use strict";
/* Chain nodes -> logical messages.
 *
 * A JSONL record is not a message. Measured: 185 distinct assistant
 * `message.id` values spread across records, 106 of them appearing more than
 * once — one reply routinely occupies several records, one per content block.
 * Rendering records directly turns a single answer into a stack of fragments.
 *
 * So records are grouped by `message.id`, and the content blocks are
 * concatenated in chain order. Block structure (text / thinking / tool_use) is
 * preserved rather than flattened to a string, because the tool blocks are what
 * the activity and provenance views are built from.
 */

/* Attachment records are 95% machinery — task reminders, token reminders, tool
   and skill listings. Only these few carry something a human put into the
   conversation, so only these are surfaced. */
const USER_FACING_ATTACHMENTS = new Set([
  "file", "edited_text_file", "pdf_reference", "queued_command", "compact_file_reference"
]);

/* What a user record actually is. Most of them are not human turns at all:
   83% carry a tool result. */
function classifyUserRecord(record){
  const content = record.message?.content;
  if (record.isCompactSummary) return "compact-summary";
  if (record.isMeta) return "meta";
  if (typeof content === "string") return "human";
  if (Array.isArray(content)){
    if (content.some(b => b?.type === "tool_result")) return "tool-result";
    if (content.some(b => b?.type === "text" || b?.type === "image")) return "human";
  }
  return "other";
}

function blocksOf(record){
  const content = record.message?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content;
  return [];
}

/* nodes: chain nodes in root -> leaf order (an active branch, or any path). */
function toMessages(nodes){
  const messages = [];
  /* The assistant message still open. It is pushed as soon as it starts, so
     later records merge into it in place and ordering is never disturbed. */
  let current = null;

  for (const node of nodes){
    const r = node.record;

    if (r.type === "assistant"){
      const id = r.message?.id || node.uuid;
      /* One API message that issues two tool calls is written as separate
         records with the first tool_result recorded BETWEEN them:

             assistant msg-A  tool_use
             user      —      tool_result
             assistant msg-A  tool_use     <- same message, later record

         So a group is not closed by an intervening tool result; it is closed
         only when a DIFFERENT assistant message id appears. Merging on
         adjacency alone split these in two, and merging on id alone could
         join distant turns. */
      if (current && current.messageId === id){
        current.blocks.push(...blocksOf(r));
        current.recordUuids.push(node.uuid);
        current.endedAt = r.timestamp ?? current.endedAt;
        continue;
      }
      current = {
        kind: "assistant",
        messageId: id,
        uuid: node.uuid,
        parentUuid: node.parentUuid,
        recordUuids: [node.uuid],
        model: r.message?.model ?? null,
        blocks: blocksOf(r),
        startedAt: r.timestamp ?? null,
        endedAt: r.timestamp ?? null,
        isError: !!r.isApiErrorMessage,
        apiErrorStatus: r.apiErrorStatus ?? null
      };
      messages.push(current);
      continue;
    }

    if (r.type === "user"){
      const role = classifyUserRecord(r);
      messages.push({
        kind: role === "human" ? "user" : role,
        uuid: node.uuid,
        parentUuid: node.parentUuid,
        recordUuids: [node.uuid],
        blocks: blocksOf(r),
        startedAt: r.timestamp ?? null,
        endedAt: r.timestamp ?? null,
        /* Present on tool-result records; the tool layer uses it. Kept out of
           the rendered text so a 200KB file dump never lands in the UI. */
        hasToolResult: r.toolUseResult !== undefined,
        toolDenialKind: r.toolDenialKind ?? null
      });
      continue;
    }

    if (r.type === "attachment"){
      const kind = r.attachment?.type || "unknown";
      messages.push({
        kind: "attachment",
        attachmentType: kind,
        userFacing: USER_FACING_ATTACHMENTS.has(kind),
        uuid: node.uuid,
        parentUuid: node.parentUuid,
        recordUuids: [node.uuid],
        filename: r.attachment?.filename ?? null,
        startedAt: r.timestamp ?? null,
        endedAt: r.timestamp ?? null,
        blocks: []
      });
      continue;
    }

    if (r.type === "system"){
      messages.push({
        kind: "system",
        subtype: r.subtype ?? null,
        level: r.level ?? null,
        uuid: node.uuid,
        parentUuid: node.parentUuid,
        recordUuids: [node.uuid],
        startedAt: r.timestamp ?? null,
        endedAt: r.timestamp ?? null,
        blocks: []
      });
    }
  }
  return messages;
}

/* The readable transcript: what a person would call the conversation. Tool
   results, attachments and system noise are structure, not dialogue. */
const dialogueOnly = (messages) =>
  messages.filter(m => m.kind === "user" || m.kind === "assistant" ||
                       m.kind === "compact-summary");

/* Plain text of a message, for display. Thinking is excluded by default: it is
   the model's private reasoning, not its answer. */
function messageText(message, { includeThinking = false } = {}){
  return (message.blocks || [])
    .filter(b => b?.type === "text" || (includeThinking && b?.type === "thinking"))
    .map(b => b.text || b.thinking || "")
    .join("")
    .trim();
}

const toolUsesIn = (message) =>
  (message.blocks || []).filter(b => b?.type === "tool_use");

module.exports = { toMessages, dialogueOnly, messageText, toolUsesIn,
                   classifyUserRecord, USER_FACING_ATTACHMENTS };
